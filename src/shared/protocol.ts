export type PageError =
  | 'language-unknown' | 'same-language' | 'unsupported-pair' | 'missing-packs'
  | 'engine-unavailable' | 'no-text' | 'translation-failed';

export type Phase = 'original' | 'preparing' | 'translating' | 'translated' | 'restoring' | 'error';

export interface DocumentRef {
  documentId?: string;
  instanceId?: string;
}

export interface PageState {
  phase: Phase;
  declared?: string;
  source?: string;
  target?: string;
  updated: number;
  failed: number;
  error?: PageError;
  blockedFrames?: number;
  instanceId?: string;
}

export type PageRequest =
  | { type: 'status'; instanceId?: string }
  | { type: 'start'; source?: string; target: string; instanceId?: string }
  | { type: 'restore'; instanceId?: string };

export interface PageEvent {
  type: 'page-state';
  state: PageState;
}

export interface PackSelection extends DocumentRef {
  source: string;
  target: string;
}

export function packSelectionKey(tabId: number): string {
  return 'packSelection:' + tabId;
}

export function sameDocument(a: DocumentRef | undefined, b: DocumentRef | undefined): boolean {
  if (!a || !b) return false;
  if (a.documentId && b.documentId) return a.documentId === b.documentId;
  return Boolean(a.instanceId && b.instanceId && a.instanceId === b.instanceId);
}

export function tabMessageOptions(ref: Pick<DocumentRef, 'documentId'>): { documentId: string } | { frameId: 0 } {
  return ref.documentId ? { documentId: ref.documentId } : { frameId: 0 };
}
