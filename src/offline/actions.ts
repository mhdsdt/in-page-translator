import type { BadgeSpec } from '../shared/badge';
import { detectTabLanguage, removeSession } from '../shared/offline';
import type { AutoTranslateTarget, EngineReply } from '../shared/offline';
import { packSelectionKey, tabMessageOptions } from '../shared/protocol';
import type { DocumentRef, PageRequest, PageState } from '../shared/protocol';

export const DEFAULT_TITLE = 'In-Page Translator';
const badgeCache = new Map<number, string>();

export interface ShortcutRequest extends DocumentRef {
  tabId: number;
  rawSource?: string;
  rawTarget?: string;
}

export function applyBadge(tabId: number, spec: BadgeSpec, title = DEFAULT_TITLE): void {
  const key = spec.text + '\0' + spec.color + '\0' + title;
  if (badgeCache.get(tabId) === key) return;
  badgeCache.set(tabId, key);
  void chrome.action?.setBadgeText?.({ tabId, text: spec.text })?.catch(() => {});
  void chrome.action?.setTitle?.({ tabId, title })?.catch(() => {});
  if (spec.text) {
    void chrome.action?.setBadgeBackgroundColor?.({ tabId, color: spec.color })?.catch(() => {});
    void chrome.action?.setBadgeTextColor?.({ tabId, color: '#ffffff' })?.catch(() => {});
  }
}

export async function startTabTranslation(target: AutoTranslateTarget): Promise<void> {
  const start: PageRequest = {
    type: 'start',
    source: target.source,
    target: target.target,
    instanceId: target.instanceId,
  };
  await chrome.tabs.sendMessage(target.tabId, start, tabMessageOptions(target)).catch(() => {});
}

export async function toggleActiveTab(
  runShortcut: (request: ShortcutRequest) => Promise<EngineReply<void> | undefined>,
): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined || !/^(https?|file):/u.test(tab.url ?? '')) return;

  const [injection] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['page.js'] });
  const documentId = injection?.documentId;
  const options = tabMessageOptions({ documentId });

  const state = await chrome.tabs.sendMessage(tab.id, { type: 'status' } satisfies PageRequest, options) as
    | PageState
    | undefined;
  if (!state || (!documentId && !state.instanceId) || state.phase === 'restoring') return;

  if (state.phase === 'translated' || state.phase === 'translating' || state.phase === 'preparing') {
    await chrome.tabs.sendMessage(
      tab.id,
      { type: 'restore', instanceId: state.instanceId } satisfies PageRequest,
      options,
    );
    return;
  }

  const prefs = await chrome.storage.local.get('targetLanguage').catch(() => ({})) as { targetLanguage?: string };
  const rawTarget = prefs.targetLanguage ?? chrome.i18n.getUILanguage() ?? 'en';
  const rawSource = state.declared ?? await detectTabLanguage(tab.id);
  const reply = await runShortcut({
    tabId: tab.id,
    documentId,
    instanceId: state.instanceId,
    rawSource,
    rawTarget,
  });
  if (!reply?.ok) {
    const reason = !reply ? 'Translation unavailable'
      : reply.error === 'unsupported-pair' ? 'Language pair unavailable'
      : reply.error === 'busy' ? 'Language pack download in progress'
      : 'Translation couldn’t start';
    applyBadge(tab.id, { text: '!', color: '#805015' }, `${DEFAULT_TITLE} — ${reason}`);
  }
}

export function registerBackgroundEvents(onToggle: () => Promise<void>): void {
  chrome.commands.onCommand.addListener(command => {
    if (command === 'toggle-translation') {
      void onToggle().catch(() => {});
    }
  });

  chrome.tabs.onRemoved.addListener(tabId => {
    badgeCache.delete(tabId);
    void removeSession(packSelectionKey(tabId));
  });
}
