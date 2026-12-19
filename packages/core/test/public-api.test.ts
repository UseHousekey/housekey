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
