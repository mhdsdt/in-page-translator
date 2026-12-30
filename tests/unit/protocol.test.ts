import assert from 'node:assert/strict';
import test from 'node:test';
import { packSelectionKey, sameDocument, tabMessageOptions } from '../../src/shared/protocol';

test('sameDocument matches native documentId when both sides provide it', () => {
  assert.equal(sameDocument({ documentId: 'doc-1', instanceId: 'a' }, { documentId: 'doc-1', instanceId: 'b' }), true);
  assert.equal(sameDocument({ documentId: 'doc-1', instanceId: 'a' }, { documentId: 'doc-2', instanceId: 'a' }), false);
});

test('sameDocument falls back to instanceId when browser omits documentId', () => {
  assert.equal(sameDocument({ instanceId: 'inst-1' }, { instanceId: 'inst-1' }), true);
  assert.equal(sameDocument({ instanceId: 'inst-1' }, { instanceId: 'inst-2' }), false);
  assert.equal(sameDocument({ documentId: 'doc-1', instanceId: 'inst-1' }, { instanceId: 'inst-1' }), true);
  assert.equal(sameDocument({}, {}), false);
  assert.equal(sameDocument(undefined, { instanceId: 'inst-1' }), false);
});

test('tabMessageOptions prefers native documentId and falls back to top frame', () => {
  assert.deepEqual(tabMessageOptions({ documentId: 'doc-42' }), { documentId: 'doc-42' });
  assert.deepEqual(tabMessageOptions({}), { frameId: 0 });
  assert.equal(packSelectionKey(7), 'packSelection:7');
});
