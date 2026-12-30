import type { DownloadProgressEvent, EngineReply, EngineRequest } from '../shared/offline';
import { EngineCoordinator } from './coordinator';

const coordinator = new EngineCoordinator({
  async onAutoTranslate(target) {
    await chrome.runtime.sendMessage({ type: 'auto-translate-ready', target });
  },
  onStatusChange(status, autoTabId) {
    if (autoTabId === undefined) return;
    void chrome.runtime.sendMessage({
      type: 'download-progress',
      tabId: autoTabId,
      download: status.download,
    } satisfies DownloadProgressEvent).catch(() => {});
  },
  isTrustedBackground(sender) {
    return !sender.tab && sender.url?.split('?')[0] === chrome.runtime.getURL('background.js');
  },
});

chrome.runtime.onMessage.addListener((
  request: EngineRequest,
  sender,
  reply: (result: EngineReply<unknown>) => void,
) => coordinator.handleMessage(request, sender, reply));
