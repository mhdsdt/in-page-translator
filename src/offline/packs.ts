import { catalog, packBytes, routeFor } from '../shared/catalog';
import type { Pack } from '../shared/catalog';
import { OfflineError } from '../shared/offline';
import type { AutoTranslateTarget, DownloadStatus, ModelBuffers, PackStatus, Pair } from '../shared/offline';
import type { DownloadReply, DownloadRequest } from './download-protocol';
import { installedPacks, removePack, writePack } from './store';

interface Download {
  state: DownloadStatus;
  controller: AbortController;
  autoTranslate?: AutoTranslateTarget;
}

export interface PackHooks {
  onPackSaved?: (pack: Pack, buffers: ModelBuffers, hasAutoTranslate: boolean) => void;
  onAutoTranslate?: (target: AutoTranslateTarget) => Promise<void>;
  onPackRemoved?: (id: string) => void;
  onStatusChange?: (status: PackStatus, autoTabId?: number) => void;
}

export class Packs {
  private installed?: Promise<Set<string>>;
  private installedCache = new Set<string>();
  private active?: Download;
  private removing = false;
  private failure?: PackStatus['failure'];
  private readonly epoch = crypto.randomUUID();
  private sequence = 0;

  constructor(private readonly hooks: PackHooks = {}) {}

  async status(): Promise<PackStatus> {
    await this.getInstalled();
    return this.snapshot();
  }

  async route(pair: Pair): Promise<Pack[]> {
    const route = requireRoute(pair);
    const installed = await this.getInstalled();
    if (route.some(pack => !installed.has(pack.id))) throw new OfflineError('missing-packs');
    return route;
  }

  async install(pair: Pair, autoTranslate?: AutoTranslateTarget): Promise<void> {
    if (this.active || this.removing) throw new OfflineError('busy');
    const route = requireRoute(pair);
    const installed = await this.getInstalled();
    if (this.active || this.removing) throw new OfflineError('busy');
    const missing = route.filter(pack => !installed.has(pack.id));
    const first = missing[0];
    this.failure = undefined;
    if (!first) {
      if (autoTranslate) void this.hooks.onAutoTranslate?.(autoTranslate).catch(() => {});
      return;
    }

    const job: Download = {
      state: progressFor(first, 1, missing.length),
      controller: new AbortController(),
      autoTranslate,
    };
    this.active = job;
    this.emit(job.autoTranslate?.tabId);
    void this.installPacks(missing, installed, job);
  }

  cancel(): void {
    if (this.active && !this.active.state.saving) {
      this.active.controller.abort();
    }
  }

  async remove(id: string): Promise<void> {
    if (this.active || this.removing) throw new OfflineError('busy');
    const pack = catalog.get(id);
    if (!pack) throw new OfflineError('unsupported-pair');
    this.removing = true;
    try {
      const installed = await this.getInstalled();
      await removePack(pack);
      installed.delete(id);
      this.hooks.onPackRemoved?.(id);
      this.emit();
    } catch {
      throw new OfflineError('storage-failed');
    } finally {
      this.removing = false;
    }
  }

  private getInstalled(): Promise<Set<string>> {
    this.installed ??= installedPacks()
      .then(set => {
        this.installedCache = set;
        return set;
      })
      .catch(() => {
        this.installed = undefined;
        throw new OfflineError('storage-failed');
      });
    return this.installed;
  }

  private snapshot(): PackStatus {
    return {
      installed: [...this.installedCache],
      download: this.active ? { ...this.active.state } : undefined,
      failure: this.failure,
      epoch: this.epoch,
      seq: ++this.sequence,
    };
  }

  private emit(autoTabId = this.active?.autoTranslate?.tabId): void {
    this.hooks.onStatusChange?.(this.snapshot(), autoTabId);
  }

  private async installPacks(route: Pack[], installed: Set<string>, job: Download): Promise<void> {
    const autoTabId = job.autoTranslate?.tabId;
    try {
      for (let index = 0; index < route.length; index++) {
        const pack = route[index]!;
        if (index > 0) {
          job.state = progressFor(pack, index + 1, route.length);
          this.emit(autoTabId);
        }
        const buffers = await download(pack, job, () => this.emit(autoTabId));
        job.controller.signal.throwIfAborted();
        job.state.saving = true;
        this.emit(autoTabId);
        await writePack(pack, buffers);
        installed.add(pack.id);
        this.hooks.onPackSaved?.(pack, buffers, Boolean(job.autoTranslate));
      }
    } catch (error) {
      if (!job.controller.signal.aborted) {
        this.failure = {
          pack: job.state.pack,
          error: job.state.saving ? 'storage-failed'
            : error instanceof OfflineError ? error.code : 'download-failed',
        };
      }
    } finally {
      this.active = undefined;
      this.emit(autoTabId);
      if (job.autoTranslate && !this.failure && !job.controller.signal.aborted) {
        await this.hooks.onAutoTranslate?.(job.autoTranslate).catch(() => {});
      }
    }
  }
}

function requireRoute(pair: Pair): Pack[] {
  const route = routeFor(pair.from, pair.to);
  if (!route.length) throw new OfflineError('unsupported-pair');
  return route;
}

function progressFor(pack: Pack, step: number, steps: number): DownloadStatus {
  return { pack: pack.id, received: 0, total: packBytes(pack, 'size'), saving: false, step, steps };
}

async function download(pack: Pack, job: Download, onProgress: () => void): Promise<ModelBuffers> {
  const { signal } = job.controller;
  signal.throwIfAborted();
  const worker = new Worker('download.js');
  try {
    return await new Promise<ModelBuffers>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      worker.addEventListener('error', () => reject(new Error('Download worker stopped')), { once: true });
      worker.addEventListener('message', ({ data }: MessageEvent<DownloadReply>) => {
        if (data.type === 'progress') {
          job.state.received = data.received;
          onProgress();
        } else if (data.type === 'complete') {
          resolve(data.buffers);
        } else {
          reject(new OfflineError(data.error));
        }
      });
      worker.postMessage({ assets: pack.assets } satisfies DownloadRequest);
    });
  } finally {
    worker.terminate();
  }
}
