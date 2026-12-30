import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectTabLanguage, hasModelPermission, isEngineSender, readSession, removeSession, writeSession,
} from '../../src/shared/offline';
import type { EngineReply } from '../../src/shared/offline';

type MessageListener = (
  request: unknown,
  sender: chrome.runtime.MessageSender,
  reply: (response: EngineReply<unknown>) => void,
) => boolean | undefined;

test('isEngineSender validates against the configured host sender path and fails closed when unset', () => {
  const prevChrome = (globalThis as { chrome?: unknown }).chrome;
  (globalThis as { chrome?: unknown }).chrome = {
    runtime: {
      id: 'ext-id',
      getURL: (path: string) => 'ext://uuid/' + path,
    },
  };
  try {
    assert.equal(isEngineSender({ id: 'ext-id', url: 'ext://uuid/offline.html' }, 'offline.html'), true);
    assert.equal(isEngineSender({ id: 'ext-id', url: 'ext://uuid/_generated_background_page.html' }, '_generated_background_page.html'), true);
    assert.equal(isEngineSender({ id: 'ext-id', url: 'ext://uuid/background.html' }, 'background.html'), true);
    assert.equal(isEngineSender({ id: 'ext-id', url: 'ext://uuid/offline.html' }, '_generated_background_page.html'), false);
    assert.equal(isEngineSender({ id: 'ext-id', url: 'ext://uuid/offline.html' }), false);
    assert.equal(isEngineSender({ id: 'ext-id', url: 'ext://uuid/offline.html', tab: { id: 1 } as chrome.tabs.Tab }, 'offline.html'), false);
    assert.equal(isEngineSender({ id: 'other-ext', url: 'ext://uuid/offline.html' }, 'offline.html'), false);
  } finally {
    (globalThis as { chrome?: unknown }).chrome = prevChrome;
  }
});

test('capability helpers degrade safely when optional MV3 APIs are absent', async () => {
  const prevChrome = (globalThis as { chrome?: unknown }).chrome;
  (globalThis as { chrome?: unknown }).chrome = {
    storage: {},
    tabs: {},
  };
  try {
    assert.equal(await readSession('k'), undefined);
    await writeSession('k', { a: 1 });
    await removeSession('k');
    assert.equal(await detectTabLanguage(1), undefined);
    assert.equal(await hasModelPermission(), true);
  } finally {
    (globalThis as { chrome?: unknown }).chrome = prevChrome;
  }
});

test('event-page host handles engine-open, badges, shortcut without documentId, and tab cleanup', async () => {
  const prevChrome = (globalThis as { chrome?: unknown }).chrome;
  const prevWindow = (globalThis as { window?: unknown }).window;

  const messageListeners: MessageListener[] = [];
  const commandListeners: Array<(command: string) => void> = [];
  const removedListeners: Array<(tabId: number) => void> = [];
  const badgeTexts: Array<{ tabId?: number; text?: string }> = [];
  const sentTabMessages: Array<{ tabId: number; message: unknown; options: unknown }> = [];
  const removedSessionKeys: string[] = [];

  (globalThis as { window?: unknown }).window = globalThis;
  (globalThis as { chrome?: unknown }).chrome = {
    runtime: {
      id: 'ext-event-page',
      getURL: (path: string) => 'ext://uuid/' + path,
      getPlatformInfo: () => Promise.resolve({ os: 'linux' }),
      sendMessage: () => Promise.resolve(undefined),
      onMessage: { addListener: (fn: MessageListener) => messageListeners.push(fn) },
    },
    action: {
      setBadgeText: (details: { tabId?: number; text?: string }) => {
        badgeTexts.push(details);
        return Promise.resolve();
      },
      setTitle: () => Promise.resolve(),
      setBadgeBackgroundColor: () => Promise.resolve(),
    },
    commands: {
      onCommand: { addListener: (fn: (command: string) => void) => commandListeners.push(fn) },
    },
    tabs: {
      query: () => Promise.resolve([{ id: 12, url: 'https://example.org/' }]),
      sendMessage: (tabId: number, message: unknown, options: unknown) => {
        sentTabMessages.push({ tabId, message, options });
        if ((message as { type?: string }).type === 'status') {
          return Promise.resolve({ phase: 'translated', updated: 3, failed: 0, instanceId: 'page-inst-1' });
        }
        return Promise.resolve({ phase: 'original', updated: 0, failed: 0, instanceId: 'page-inst-1' });
      },
      detectLanguage: () => Promise.resolve('fr'),
      onRemoved: { addListener: (fn: (tabId: number) => void) => removedListeners.push(fn) },
    },
    scripting: {
      executeScript: () => Promise.resolve([{ frameId: 0 }]),
    },
    storage: {
      local: { get: () => Promise.resolve({}) },
      session: {
        remove: (key: string) => {
          removedSessionKeys.push(key);
          return Promise.resolve();
        },
      },
    },
    i18n: { getUILanguage: () => 'en' },
  };

  try {
    await import('../../src/offline/host-event-page');
    assert.equal(messageListeners.length, 1);
    const onMessage = messageListeners[0]!;

    let openReply: EngineReply<unknown> | undefined;
    onMessage({ type: 'engine-open' }, { id: 'ext-event-page' }, reply => { openReply = reply; });
    assert.deepEqual(openReply, { ok: true, value: undefined });

    let badgeReply: EngineReply<unknown> | undefined;
    onMessage(
      { type: 'page-state', state: { phase: 'translated', target: 'de', updated: 2, failed: 0 } },
      { id: 'ext-event-page', tab: { id: 12 } as chrome.tabs.Tab },
      reply => { badgeReply = reply; },
    );
    assert.deepEqual(badgeReply, { ok: true, value: undefined });
    assert.deepEqual(badgeTexts.at(-1), { tabId: 12, text: 'DE' });
    const countAfterFirst = badgeTexts.length;
    onMessage(
      { type: 'page-state', state: { phase: 'translated', target: 'de', updated: 5, failed: 0 } },
      { id: 'ext-event-page', tab: { id: 12 } as chrome.tabs.Tab },
      () => {},
    );
    assert.equal(badgeTexts.length, countAfterFirst);

    let foreignReply: EngineReply<unknown> | undefined;
    onMessage({ type: 'engine-open' }, { id: 'foreign' }, reply => { foreignReply = reply; });
    assert.equal(foreignReply, undefined);

    commandListeners[0]!('toggle-translation');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(sentTabMessages, [
      { tabId: 12, message: { type: 'status' }, options: { frameId: 0 } },
      { tabId: 12, message: { type: 'restore', instanceId: 'page-inst-1' }, options: { frameId: 0 } },
    ]);

    removedListeners[0]!(12);
    assert.deepEqual(removedSessionKeys, ['packSelection:12']);
  } finally {
    (globalThis as { chrome?: unknown }).chrome = prevChrome;
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});
