import { takeBucketedBatch, takePrefixBatch } from '../shared/batch';
import { LruCache } from '../shared/cache';
import { inputs, outputs, routeFor } from '../shared/catalog';
import type { Pack } from '../shared/catalog';
import { catalogLanguage } from '../shared/languages';
import { MAX_TRANSLATION_CHARS, OfflineError } from '../shared/offline';
import type {
  AutoTranslateTarget, EngineReply, EngineRequest, PacksEvent, PackStatus, Pair,
} from '../shared/offline';
import type { ShortcutRequest } from './actions';
import { Packs } from './packs';
import { Translator } from './translator';

interface Job {
  pair: Pair;
  text: string;
  html: boolean;
  reply: (result: EngineReply<string>) => void;
}

export interface EngineHost {
  onAutoTranslate(target: AutoTranslateTarget): Promise<void>;
  onStatusChange?(status: PackStatus, autoTabId?: number): void;
  onWarmChange?(warm: boolean): void;
  isTrustedBackground?(sender: chrome.runtime.MessageSender): boolean;
}

const MAX_QUEUED = 256;
const MAX_BATCH_REQUEST_ITEMS = 32;
const COALESCE_MS = 4;
const COALESCE_IMMEDIATE_ITEMS = 16;
const CACHE_CAPACITY = 4_096;
const MAX_CACHE_CHARS = 400;

export function errorReply(error: unknown): EngineReply<never> {
  return { ok: false, error: error instanceof OfflineError ? error.code : 'engine-unavailable' };
}

export class EngineCoordinator {
  private readonly translationCache = new LruCache<string, string>(CACHE_CAPACITY);
  private readonly translator: Translator;
  private readonly packs: Packs;
  private readonly queue: Job[] = [];
  private readonly warmingRoutes = new Set<string>();
  private inFlight = 0;
  private burstBatches = 0;
  private coalesceTimer: number | undefined;

  constructor(private readonly host: EngineHost) {
    this.translator = new Translator(warm => this.host.onWarmChange?.(warm));
    this.packs = new Packs({
      onPackSaved: (pack, buffers, hasAutoTranslate) => {
        if (!hasAutoTranslate) return;
        this.translator.seedPack(pack, buffers);
        this.translator.warmRuntime();
      },
      onAutoTranslate: target => this.host.onAutoTranslate(target),
      onPackRemoved: id => {
        this.translationCache.clear();
        this.translator.evictPack(id);
      },
      onStatusChange: (status, autoTabId) => {
        void chrome.runtime.sendMessage({ type: 'packs-updated', status } satisfies PacksEvent).catch(() => {});
        this.host.onStatusChange?.(status, autoTabId);
      },
    });
  }

  shortcutTranslate(request: ShortcutRequest): Promise<void> {
    const from = catalogLanguage(request.rawSource, inputs);
    const to = catalogLanguage(request.rawTarget, outputs) ?? 'en';
    if (!from || from === to || !routeFor(from, to).length) {
      return Promise.reject(new OfflineError('unsupported-pair'));
    }
    return this.packs.install({ from, to }, {
      tabId: request.tabId,
      documentId: request.documentId,
      instanceId: request.instanceId,
      source: from,
      target: to,
    });
  }

  handleMessage(
    request: EngineRequest,
    sender: chrome.runtime.MessageSender,
    reply: (result: EngineReply<unknown>) => void,
  ): boolean | undefined {
    if (sender.id !== chrome.runtime.id || !request) return;
    const url = sender.url?.split('?')[0];
    const popup = url === chrome.runtime.getURL('popup.html');
    const manager = url === chrome.runtime.getURL('packs.html');
    const background = this.host.isTrustedBackground?.(sender) ?? false;
    const content = Boolean(sender.tab) && !popup && !manager;

    if (request.type === 'engine-translate-batch' && content) {
      if (!Array.isArray(request.items) || request.items.length === 0 || request.items.length > MAX_BATCH_REQUEST_ITEMS) {
        reply({ ok: false, error: 'busy' });
        return;
      }
      const results = new Array<EngineReply<string>>(request.items.length);
      let remaining = 0;
      const finish = () => {
        if (remaining === 0) reply({ ok: true, value: results });
      };
      for (let index = 0; index < request.items.length; index++) {
        const item = request.items[index];
        if (!item || typeof item.text !== 'string' || item.text.length > MAX_TRANSLATION_CHARS) {
          results[index] = { ok: false, error: 'busy' };
          continue;
        }
        const html = Boolean(item.html);
        const cached = this.lookupTranslation(request, html, item.text);
        if (cached !== undefined) {
          results[index] = { ok: true, value: cached };
          continue;
        }
        if (this.queue.length >= MAX_QUEUED) {
          results[index] = { ok: false, error: 'busy' };
          continue;
        }
        remaining++;
        this.queue.push({
          pair: request,
          text: item.text,
          html,
          reply: itemReply => {
            results[index] = itemReply;
            remaining--;
            finish();
          },
        });
      }
      if (remaining === 0) {
        reply({ ok: true, value: results });
        return;
      }
      this.scheduleDrain();
      return true;
    }

    let work: Promise<unknown>;
    if (request.type === 'engine-prepare' && (content || popup)) {
      work = this.packs.route(request).then(route => this.translator.prepare(route));
    } else if (request.type === 'packs-state' && (popup || manager || background)) {
      work = this.packs.status();
    } else if (request.type === 'packs-install' && (popup || manager || background)) {
      work = this.packs.install(request, request.autoTranslate);
    } else if (request.type === 'packs-remove' && manager) {
      work = this.packs.remove(request.id);
    } else if (request.type === 'packs-cancel' && (popup || manager)) {
      this.packs.cancel();
      reply({ ok: true, value: undefined });
      return;
    } else if (request.type === 'shortcut-translate' && background) {
      work = this.shortcutTranslate(request);
    } else return;

    void work.then(value => reply({ ok: true, value }), error => reply(errorReply(error)));
    return true;
  }

  private storeTranslation(pair: Pair, html: boolean, text: string, value: string): void {
    if (text.length <= MAX_CACHE_CHARS) {
      this.translationCache.set(cacheKey(pair, html, text), value);
    }
  }

  private lookupTranslation(pair: Pair, html: boolean, text: string): string | undefined {
    if (text.length > MAX_CACHE_CHARS) return undefined;
    return this.translationCache.get(cacheKey(pair, html, text));
  }

  private readonly scheduleDrain = (): void => {
    if (!this.queue.length) return;
    if (this.inFlight === 0 && this.queue.length < COALESCE_IMMEDIATE_ITEMS) {
      if (this.coalesceTimer !== undefined) return;
      this.coalesceTimer = window.setTimeout(() => {
        this.coalesceTimer = undefined;
        this.pump();
      }, COALESCE_MS);
      return;
    }
    window.clearTimeout(this.coalesceTimer);
    this.coalesceTimer = undefined;
    this.pump();
  };

  private maybeWarmExtra(pair: Pair, route: readonly Pack[], pendingCount: number): void {
    const key = pair.from + ':' + pair.to;
    if (this.warmingRoutes.has(key)) return;
    const desired = Math.min(this.translator.maxConcurrency(route), 1 + Math.ceil(pendingCount / 10));
    this.warmingRoutes.add(key);
    void this.packs.route(pair)
      .then(verified => this.translator.warmExtra(verified, desired, this.scheduleDrain), () => {})
      .finally(() => this.warmingRoutes.delete(key));
  }

  private pump(): void {
    while (this.queue.length) {
      const { pair } = this.queue[0]!;
      const samePair = (job: Job) => job.pair.from === pair.from && job.pair.to === pair.to;
      const route = routeFor(pair.from, pair.to);
      if (!route.length) {
        const invalid = takePrefixBatch(this.queue, samePair, job => job.text.length, { maxItems: 32, maxChars: 10_000 });
        this.queue.splice(0, invalid.length);
        for (const job of invalid) job.reply({ ok: false, error: 'unsupported-pair' });
        continue;
      }

      let queuedItems = 0;
      let queuedChars = 0;
      const scanCap = Math.min(this.queue.length, 64);
      for (let index = 0; index < scanCap; index++) {
        const job = this.queue[index]!;
        if (!samePair(job)) break;
        queuedItems++;
        queuedChars += job.text.length;
      }

      const slotIndex = this.translator.acquireReadySlot(route);
      if (slotIndex === undefined) {
        if (queuedItems >= 8 || queuedChars >= 400) {
          this.maybeWarmExtra(pair, route, queuedItems);
        }
        break;
      }

      const preferLong = this.burstBatches > 0 && this.translator.maxConcurrency(route) > 1;
      const batch = takeBucketedBatch(this.queue, samePair, job => job.text.length, {
        preferShort: this.burstBatches === 0,
        preferLong,
      });
      if (!batch.length) break;

      this.burstBatches++;
      this.inFlight++;
      void this.processBatch(slotIndex, pair, batch).finally(() => {
        this.inFlight--;
        if (!this.queue.length && this.inFlight === 0) this.burstBatches = 0;
        if (this.queue.length) this.scheduleDrain();
      });

      if (this.queue.length >= 8) {
        this.maybeWarmExtra(pair, route, this.queue.length);
      }
    }
  }

  private async processBatch(slotIndex: number, pair: Pair, batch: Job[]): Promise<void> {
    let route;
    try {
      route = await this.packs.route(pair);
    } catch (error) {
      const reply = errorReply(error);
      for (const job of batch) job.reply(reply);
      return;
    }

    try {
      const translations = await this.translator.translateOn(
        slotIndex,
        route,
        batch.map(({ text, html }) => ({ text, html })),
      );
      batch.forEach((job, index) => {
        const value = translations[index];
        if (value === undefined) {
          job.reply({ ok: false, error: 'engine-unavailable' });
        } else {
          this.storeTranslation(pair, job.html, job.text, value);
          job.reply({ ok: true, value });
        }
      });
    } catch (error) {
      if (batch.length === 1 || (error instanceof OfflineError &&
        (error.code === 'missing-packs' || error.code === 'unsupported-pair'))) {
        const reply = errorReply(error);
        for (const job of batch) job.reply(reply);
        return;
      }
      await this.translateIndividually(pair, route, batch);
    }
  }

  private async translateIndividually(pair: Pair, route: Pack[], batch: Job[]): Promise<void> {
    for (const job of batch) {
      try {
        const [value] = await this.translator.translate(route, [{ text: job.text, html: job.html }]);
        if (value === undefined) {
          job.reply({ ok: false, error: 'engine-unavailable' });
        } else {
          this.storeTranslation(pair, job.html, job.text, value);
          job.reply({ ok: true, value });
        }
      } catch (itemError) {
        job.reply(errorReply(itemError));
      }
    }
  }
}

function cacheKey(pair: Pair, html: boolean, text: string): string {
  return pair.from + '\0' + pair.to + '\0' + (html ? 'h' : 'p') + '\0' + text;
}
