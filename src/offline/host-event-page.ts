import { badgeForDownload, badgeForPage } from '../shared/badge';
import type { EngineReply, EngineRequest } from '../shared/offline';
import type { PageEvent } from '../shared/protocol';
import { applyBadge, registerBackgroundEvents, startTabTranslation, toggleActiveTab } from './actions';
import { EngineCoordinator, errorReply } from './coordinator';

const KEEPALIVE_MS = 15_000;
let keepaliveTimer: number | undefined;
let downloading = false;
let warmWorker = false;

// Non-persistent MV3 event pages suspend after ~30 s idle; stay awake only during downloads or warm worker TTL.
function syncKeepalive(): void {
  if (downloading || warmWorker) {
    if (keepaliveTimer !== undefined) return;
    keepaliveTimer = window.setInterval(() => {
      void chrome.runtime.getPlatformInfo?.().catch(() => {});
    }, KEEPALIVE_MS);
  } else if (keepaliveTimer !== undefined) {
    window.clearInterval(keepaliveTimer);
    keepaliveTimer = undefined;
  }
}

const coordinator = new EngineCoordinator({
  onAutoTranslate: startTabTranslation,
  onWarmChange(warm) {
    warmWorker = warm;
    syncKeepalive();
  },
  onStatusChange(status, autoTabId) {
    downloading = Boolean(status.download);
    syncKeepalive();
    if (autoTabId !== undefined) {
      applyBadge(autoTabId, status.download ? badgeForDownload(status.download) : { text: '', color: '' });
    }
  },
});

type EventPageMessage = EngineRequest | PageEvent;

chrome.runtime.onMessage.addListener((
  request: EventPageMessage,
  sender,
  reply: (result: EngineReply<unknown>) => void,
) => {
  if (sender.id !== chrome.runtime.id || !request) return;

  if (request.type === 'engine-open') {
    reply({ ok: true, value: undefined });
    return;
  }

  if (request.type === 'page-state' && sender.tab?.id !== undefined) {
    applyBadge(sender.tab.id, badgeForPage(request.state));
    reply({ ok: true, value: undefined });
    return;
  }

  return coordinator.handleMessage(request as EngineRequest, sender, reply);
});

registerBackgroundEvents(() => toggleActiveTab(async request => {
  try {
    await coordinator.shortcutTranslate(request);
    return { ok: true, value: undefined };
  } catch (error) {
    return errorReply(error);
  }
}));
