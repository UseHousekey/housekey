import { describe, expect, it } from 'vitest';
import * as core from '@housekey/core';
import * as internal from '@housekey/core/internal';

// @ts-expect-error The framework schema is internal; only hkPerson is public.
type _HiddenSchema = typeof import('@housekey/core').schema;

describe('public package API', () => {
  it('exposes the people table but not the rest of the framework schema', () => {
    expect(core.hkPerson).toBe(internal.hkPerson);
    expect('schema' in core).toBe(false);
    expect('hkSession' in core).toBe(false);
    expect(internal.schema.hkSession).toBeDefined();
  });
});

describe('isLocalAddress', () => {
  it('accepts loopback and private addresses as URLs write them', () => {
    for (const url of ['http://localhost:8123', 'http://ha.localhost', 'http://127.0.0.1', 'http://10.0.0.5', 'http://172.16.0.1', 'http://172.31.255.255', 'http://192.168.1.20:8123', 'http://[::1]:8123', 'http://[fd12:3456::1]']) {
      expect(core.isLocalAddress(new URL(url).hostname), url).toBe(true);
    }
  });

  it('refuses public addresses and names', () => {
    for (const url of ['http://8.8.8.8', 'http://172.32.0.1', 'http://192.169.1.1', 'http://[2001:db8::1]', 'http://ha.example.com', 'http://homeassistant.local', 'http://10.0.0.5.example.com']) {
      expect(core.isLocalAddress(new URL(url).hostname), url).toBe(false);
    }
  });
});
