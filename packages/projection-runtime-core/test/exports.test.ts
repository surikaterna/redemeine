import { describe, expect, test } from '@jest/globals';
import * as runtime from '../src';

describe('projection-runtime-core exports', () => {
  test('exports shared dispatch without exposing authoring helpers', () => {
    expect(typeof runtime.resolveEventHandler).toBe('function');
    expect(runtime).not.toHaveProperty('createProjection');
    expect(runtime).not.toHaveProperty('joinInitializer');
  });
});
