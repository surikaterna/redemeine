import assert from 'node:assert/strict';
import {
  type ProjectionQueueRegistryManifest,
  createProjectionDispatchBindingProof,
  matchesProjectionDispatchBinding,
  validateProjectionQueueRegistryManifest
} from '@redemeine/projection-runtime-core';
import { test } from '@jest/globals';

const hash = `sha256:${'b'.repeat(64)}` as const;
function fixture(queueId = 'join-set', sourceStartAnchors: Readonly<Record<string, number>> = {}): ProjectionQueueRegistryManifest {
  return {
    version: 1,
    queueId,
    manifestId: hash,
    registryGeneration: 'set-generation',
    identity: { version: 1, normalizedDefinitionRegistryDigest: hash, normalizedRuntimeConfigurationDigest: hash, executableCodeArtifactDigest: hash },
    definitions: [
      {
        projectionName: 'boards',
        generation: 'set-generation',
        joined: true,
        joinMembership: 'set-v1',
        sourceSelectors: ['Order', 'Board'],
        definitionHash: hash,
        projectionChanges: 'join-changes'
      }
    ],
    sourceStartAnchors
  };
}

test('dispatch proof preserves scalar field order and isolates the original anchors while comparing canonically', () => {
  const sourceA = '00000000-0000-4000-8000-000000000000';
  const sourceB = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const anchors = Object.assign(Object.create(null) as Record<string, number>, { [sourceB]: 2, [sourceA]: 1 });
  const base = fixture('scalar', anchors);
  const manifest = { ...base, definitions: base.definitions.map(({ joinMembership: _set, ...entry }) => entry) };
  const reordered = { ...manifest, sourceStartAnchors: { [sourceA]: 1, [sourceB]: 2 } };
  const proof = createProjectionDispatchBindingProof(manifest);
  assert(matchesProjectionDispatchBinding({ version: 1, manifest: reordered }, { version: 1, manifest }));
  assert.equal(JSON.stringify(proof.manifest), JSON.stringify(manifest));
  anchors[sourceA] = 3;
  assert.equal(proof.manifest.sourceStartAnchors[sourceA], 1);
  assert(!matchesProjectionDispatchBinding(createProjectionDispatchBindingProof(manifest), proof));
});

function assertDefinitionMismatch(original: ProjectionQueueRegistryManifest, definitions: ProjectionQueueRegistryManifest['definitions']) {
  const bound = createProjectionDispatchBindingProof(original);
  const changed = createProjectionDispatchBindingProof({ ...original, definitions });
  assert.deepEqual(validateProjectionQueueRegistryManifest(changed.manifest), []);
  assert(matchesProjectionDispatchBinding(createProjectionDispatchBindingProof(original), bound));
  assert(!matchesProjectionDispatchBinding(changed, bound));
}

test('matching IDs and hashes cannot mask reversed sourceSelectors', () => {
  const original = fixture();
  const reversed = original.definitions.map((entry) => ({ ...entry, sourceSelectors: [...entry.sourceSelectors].reverse() }));
  assertDefinitionMismatch(original, reversed);
});

test('matching IDs and hashes cannot mask a dropped final definition', () => {
  const base = fixture();
  const [first] = base.definitions;
  assert(first);
  const original = { ...base, definitions: [first, { ...first, projectionName: 'summaries' }] };
  assertDefinitionMismatch(original, original.definitions.slice(0, -1));
});

test.each([true, false])('matching IDs cannot mask membership or recording policy differences (set: %s)', (set) => {
  const base = fixture();
  const proof = (recording?: string, useSet = set) =>
    createProjectionDispatchBindingProof({
      ...base,
      definitions: base.definitions.map(({ joinMembership: _set, projectionChanges: _recording, ...entry }) => ({
        ...entry,
        ...(useSet ? { joinMembership: 'set-v1' as const } : {}),
        ...(recording ? { projectionChanges: recording } : {})
      }))
    });
  for (const recording of [undefined, 'join-changes']) {
    const bound = proof(recording);
    assert(matchesProjectionDispatchBinding(proof(recording), bound));
    assert(!matchesProjectionDispatchBinding(undefined, bound));
    assert(!matchesProjectionDispatchBinding(proof(recording, !set), bound));
    assert(!matchesProjectionDispatchBinding(proof(recording ? undefined : 'join-changes'), bound));
    assert(!matchesProjectionDispatchBinding(proof('other'), bound));
  }
});
