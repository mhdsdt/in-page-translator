import { badgeForDownload, badgeForPage } from '../shared/badge';
import type { DownloadProgressEvent, EngineReply, EngineRequest } from '../shared/offline';
import type { PageEvent } from '../shared/protocol';
import { applyBadge, registerBackgroundEvents, startTabTranslation, toggleActiveTab } from './actions';

const DOCUMENT = 'offline.html';
let opening: Promise<void> | undefined;

type BackgroundMessage = EngineRequest | PageEvent | DownloadProgressEvent;

async function openDocument(): Promise<void> {
  const documents = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [chrome.runtime.getURL(DOCUMENT)],
  });
  if (documents.length) return;
  await chrome.offscreen.createDocument({
    url: DOCUMENT,
    reasons: [chrome.offscreen.Reason.WORKERS],
    justification: 'Install language packs and run local translation in WebAssembly workers.',
  });
}

function ensureDocument(): Promise<void> {
  opening ??= openDocument().finally(() => { opening = undefined; });
  return opening;
}

chrome.runtime.onMessage.addListener((
  request: BackgroundMessage,
  sender,
  reply: (response: EngineReply<void>) => void,
) => {
  if (sender.id !== chrome.runtime.id) return;

  if (request?.type === 'engine-open') {
    void ensureDocument().then(
      () => reply({ ok: true, value: undefined }),
      () => reply({ ok: false, error: 'engine-unavailable' }),
    );
    return true;
  }

  if (request?.type === 'auto-translate-ready' && sender.url === chrome.runtime.getURL(DOCUMENT)) {
    void startTabTranslation(request.target).then(() => reply({ ok: true, value: undefined }));
    return true;
  }

  if (request?.type === 'page-state' && sender.tab?.id !== undefined) {
    applyBadge(sender.tab.id, badgeForPage(request.state));
    reply({ ok: true, value: undefined });
    return;
  }

  if (request?.type === 'download-progress' && sender.url === chrome.runtime.getURL(DOCUMENT)) {
    applyBadge(request.tabId, request.download ? badgeForDownload(request.download) : { text: '', color: '' });
    reply({ ok: true, value: undefined });
  }
});

registerBackgroundEvents(() => toggleActiveTab(async request => {
  await ensureDocument();
  return await chrome.runtime.sendMessage({
    type: 'shortcut-translate',
    ...request,
  } satisfies EngineRequest) as EngineReply<void> | undefined;
}));
