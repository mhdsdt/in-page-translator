import type { ModelBuffers, Pair } from '../shared/offline';

interface WorkerCall {
  id: number;
  name: string;
  args: unknown[];
}

interface TranslateRequest {
  models: Pair[];
  texts: Array<{ text: string; html?: boolean; qualityScores?: boolean }>;
}

interface AlignedMemory {
  getByteArrayView(): Int8Array;
}

interface AlignedMemoryList {
  push_back(memory: AlignedMemory): void;
}

interface VectorString {
  push_back(text: string): void;
  delete(): void;
}

interface VectorResponseOptions {
  push_back(options: { alignment: boolean; html: boolean; qualityScores: boolean }): void;
  delete(): void;
}

interface TranslatedResponse {
  getTranslatedText(): string;
}

interface ResponseVector {
  get(index: number): TranslatedResponse;
  delete(): void;
}

interface TranslationModel {
  delete(): void;
}

interface BlockingService {
  translate(model: TranslationModel, input: VectorString, options: VectorResponseOptions): ResponseVector;
  translateViaPivoting(
    first: TranslationModel,
    second: TranslationModel,
    input: VectorString,
    options: VectorResponseOptions,
  ): ResponseVector;
}

interface BergamotModule {
  BlockingService: new (options: { cacheSize: number }) => BlockingService;
  AlignedMemory: new (byteLength: number, alignment: number) => AlignedMemory;
  AlignedMemoryList: new () => AlignedMemoryList;
  TranslationModel: new (
    config: string,
    model: AlignedMemory,
    shortlist: AlignedMemory,
    vocabs: AlignedMemoryList,
    qualityModel: null,
  ) => TranslationModel;
  VectorString: new () => VectorString;
  VectorResponseOptions: new () => VectorResponseOptions;
  instantiateWasm?: (
    info: WebAssembly.Imports,
    accept: (instance: WebAssembly.Instance) => void,
  ) => Record<string, never>;
  onRuntimeInitialized?: () => void;
}

interface WorkerScope {
  Module?: BergamotModule;
  location: Location;
  fetch: typeof fetch;
  importScripts(...urls: string[]): void;
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<WorkerCall>) => void): void;
}

const workerScope = self as unknown as WorkerScope;

const MODEL_CONFIG = [
  'beam-size: 1',
  'normalize: 1.0',
  'word-penalty: 0',
  'cpu-threads: 0',
  'gemm-precision: int8shiftAlphaAll',
  'skip-cost: true',
  'alignment: soft',
  'quiet: true',
  'quiet-translation: true',
  'max-length-break: 128',
  'mini-batch-words: 1024',
  'workspace: 128',
  'max-length-factor: 2.0',
  '',
].join('\n');

let moduleInstance: BergamotModule | undefined;
let service: BlockingService | undefined;
const models = new Map<string, TranslationModel>();

function modelKey(pair: Pair): string {
  return pair.from + ':' + pair.to;
}

function createGemmBridge() {
  type Fn4 = (a: number, b: number, c: number, d: number) => void;
  type Fn6 = (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  type Fn9 = (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  type Fn12 = (
    a: number, b: number, c: number, d: number, e: number, f: number,
    g: number, h: number, i: number, j: number, k: number, l: number,
  ) => void;

  let prepareA!: Fn6;
  let prepareB!: Fn6;
  let prepareBFromTransposed!: Fn6;
  let prepareBFromQuantizedTransposed!: Fn4;
  let prepareBias!: Fn9;
  let multiplyAndAddBias!: Fn12;
  let selectColumnsOfB!: Fn6;

  return {
    imports: {
      int8_prepare_a: (a: number, b: number, c: number, d: number, e: number, f: number) =>
        prepareA(a, b, c, d, e, f),
      int8_prepare_b: (a: number, b: number, c: number, d: number, e: number, f: number) =>
        prepareB(a, b, c, d, e, f),
      int8_prepare_b_from_transposed: (a: number, b: number, c: number, d: number, e: number, f: number) =>
        prepareBFromTransposed(a, b, c, d, e, f),
      int8_prepare_b_from_quantized_transposed: (a: number, b: number, c: number, d: number) =>
        prepareBFromQuantizedTransposed(a, b, c, d),
      int8_prepare_bias: (
        a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number,
      ) => prepareBias(a, b, c, d, e, f, g, h, i),
      int8_multiply_and_add_bias: (
        a: number, b: number, c: number, d: number, e: number, f: number,
        g: number, h: number, i: number, j: number, k: number, l: number,
      ) => multiplyAndAddBias(a, b, c, d, e, f, g, h, i, j, k, l),
      int8_select_columns_of_b: (a: number, b: number, c: number, d: number, e: number, f: number) =>
        selectColumnsOfB(a, b, c, d, e, f),
    },
    bind(exports: WebAssembly.Exports) {
      prepareA = exports['int8PrepareAFallback'] as Fn6;
      prepareB = exports['int8PrepareBFallback'] as Fn6;
      prepareBFromTransposed = exports['int8PrepareBFromTransposedFallback'] as Fn6;
      prepareBFromQuantizedTransposed = exports['int8PrepareBFromQuantizedTransposedFallback'] as Fn4;
      prepareBias = exports['int8PrepareBiasFallback'] as Fn9;
      multiplyAndAddBias = exports['int8MultiplyAndAddBiasFallback'] as Fn12;
      selectColumnsOfB = exports['int8SelectColumnsOfBFallback'] as Fn6;
    },
  };
}

function loadRuntime(wasmModule?: WebAssembly.Module): Promise<BergamotModule> {
  return new Promise((resolve, reject) => {
    const gemm = createGemmBridge();
    const emscripten = {} as BergamotModule;
    emscripten.instantiateWasm = (info, accept) => {
      const imports: WebAssembly.Imports = { ...info, wasm_gemm: gemm.imports };
      const instantiated = wasmModule
        ? WebAssembly.instantiate(wasmModule, imports)
        : workerScope.fetch(new URL('./bergamot-translator-worker.wasm', workerScope.location.href))
            .then(response => WebAssembly.instantiateStreaming(response, imports))
            .then(({ instance }) => instance);
      void instantiated.then(instance => {
        gemm.bind(instance.exports);
        accept(instance);
      }, reject);
      return {};
    };
    emscripten.onRuntimeInitialized = () => resolve(emscripten);
    workerScope.Module = emscripten;
    try {
      workerScope.importScripts('bergamot-translator-worker.js');
    } catch (error) {
      reject(error);
    }
  });
}

function alignedCopy(mod: BergamotModule, buffer: ArrayBuffer, alignment: number): AlignedMemory {
  const bytes = new Int8Array(buffer);
  const memory = new mod.AlignedMemory(bytes.byteLength, alignment);
  memory.getByteArrayView().set(bytes);
  return memory;
}

async function initialize(options?: { cacheSize?: number; wasmModule?: WebAssembly.Module }): Promise<void> {
  const mod = await loadRuntime(options?.wasmModule);
  moduleInstance = mod;
  service = new mod.BlockingService({ cacheSize: Math.max(options?.cacheSize ?? 0, 0) });
}

function loadTranslationModel(pair: Pair, buffers: ModelBuffers): void {
  if (!moduleInstance) throw new Error('Translation runtime not initialized');
  const key = modelKey(pair);
  models.get(key)?.delete();
  const uniqueVocabs = buffers.vocabs.filter((vocab, index, list) => !list.slice(0, index).includes(vocab));
  const modelMemory = alignedCopy(moduleInstance, buffers.model, 256);
  const shortlistMemory = alignedCopy(moduleInstance, buffers.shortlist, 64);
  const vocabs = new moduleInstance.AlignedMemoryList();
  for (const vocab of uniqueVocabs) {
    vocabs.push_back(alignedCopy(moduleInstance, vocab, 64));
  }
  models.set(key, new moduleInstance.TranslationModel(MODEL_CONFIG, modelMemory, shortlistMemory, vocabs, null));
}

function freeTranslationModel(pair: Pair): void {
  const key = modelKey(pair);
  const model = models.get(key);
  if (!model) return;
  models.delete(key);
  model.delete();
}

function translate(request: TranslateRequest): Array<{ target: { text: string } }> {
  if (!moduleInstance || !service) throw new Error('Translation runtime not initialized');
  const input = new moduleInstance.VectorString();
  const options = new moduleInstance.VectorResponseOptions();
  for (const item of request.texts) {
    input.push_back(item.text);
    options.push_back({ alignment: false, html: Boolean(item.html), qualityScores: Boolean(item.qualityScores) });
  }
  const route = request.models.map(pair => {
    const model = models.get(modelKey(pair));
    if (!model) throw new Error('Model not loaded: ' + modelKey(pair));
    return model;
  });

  let responses: ResponseVector | undefined;
  try {
    responses = route.length > 1
      ? service.translateViaPivoting(route[0]!, route[1]!, input, options)
      : service.translate(route[0]!, input, options);
    const out = new Array<{ target: { text: string } }>(request.texts.length);
    for (let index = 0; index < request.texts.length; index++) {
      out[index] = { target: { text: responses.get(index).getTranslatedText() } };
    }
    return out;
  } finally {
    responses?.delete();
    input.delete();
    options.delete();
  }
}

const handlers: Record<string, (...args: never[]) => unknown> = {
  initialize: initialize as (...args: never[]) => unknown,
  loadTranslationModel: loadTranslationModel as (...args: never[]) => unknown,
  freeTranslationModel: freeTranslationModel as (...args: never[]) => unknown,
  translate: translate as (...args: never[]) => unknown,
};

workerScope.addEventListener('message', async ({ data: { id, name, args } }) => {
  try {
    const handler = handlers[name];
    if (!handler) throw new TypeError(`Unknown worker method: ${name}`);
    const result = await handler(...(args as never[]));
    workerScope.postMessage({ id, result });
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    workerScope.postMessage({ id, error: { name: err.name, message: err.message, stack: err.stack } });
  }
});
