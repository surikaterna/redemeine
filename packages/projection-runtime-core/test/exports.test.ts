import { describe, expect, test } from '@jest/globals';
import * as runtime from '../src';

describe('projection-runtime-core exports', () => {
  test('executes definitions without exposing authoring helpers', () => {
    expect(typeof runtime.ProjectionDaemon).toBe('function');
    expect(runtime).not.toHaveProperty('createProjection');
    expect(runtime).not.toHaveProperty('joinInitializer');
  });
});
