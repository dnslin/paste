import { NextResponse } from 'next/server';
import { ApiError, error, INTERNAL_ERROR, NOT_FOUND, RATE_LIMITED, VALIDATION_ERROR } from '@/lib/api-response';
import { isStorageFull } from '@/lib/storage-quota';

export const MAX_CREDENTIAL_BODY_BYTES = 8192;
export const MAX_CREATE_BODY_BYTES = 4 * 1024 * 1024;
const MAX_JSON_READS = 8;
const globalReads = globalThis as unknown as { bodyReadResources?: { jsonReads: number } };
const reads = globalReads.bodyReadResources ??= { jsonReads: 0 };

export function cancelRequestBody(request: Request): void {
  if (!request.bodyUsed) void request.body?.cancel().catch((error) => console.error('Cancel request body failed:', error));
}

export async function readBoundedBody(request: Request, maximum: number, timeout = 120000): Promise<Buffer> {
  if (Number(request.headers.get('content-length')) > maximum) {
    cancelRequestBody(request);
    throw new ApiError('PAYLOAD_TOO_LARGE', '请求内容过大');
  }
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  let buffer = Buffer.alloc(0);
  let size = 0;
  let onAbort: () => void = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const cancel = (cause?: ApiError) => {
    if (stopped) return;
    stopped = true;
    void reader.cancel(cause).catch((error) => console.error('Cancel request body failed:', error));
  };
  const interrupted = new Promise<never>((_resolve, reject) => {
    const stop = (cause: ApiError) => {
      reject(cause);
      cancel(cause);
    };
    onAbort = () => stop(new ApiError('REQUEST_ABORTED', '请求已取消'));
    timer = setTimeout(() => stop(new ApiError('REQUEST_TIMEOUT', '请求超时，请重试')), timeout);
    request.signal.addEventListener('abort', onAbort, { once: true });
    if (request.signal.aborted) onAbort();
  });
  const read = async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > maximum) {
        cancel();
        throw new ApiError('PAYLOAD_TOO_LARGE', '请求内容过大');
      }
      if (size + value.byteLength > buffer.length) {
        const grown = Buffer.allocUnsafe(Math.min(maximum, Math.max(size + value.byteLength, buffer.length * 2, 1024)));
        buffer.copy(grown, 0, 0, size);
        buffer = grown;
      }
      buffer.set(value, size);
      size += value.byteLength;
    }
    return buffer.subarray(0, size);
  };
  try {
    return await Promise.race([read(), interrupted]);
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

export async function readBoundedJson(request: Request, maximum = MAX_CREDENTIAL_BODY_BYTES): Promise<unknown> {
  if (reads.jsonReads >= MAX_JSON_READS) {
    cancelRequestBody(request);
    throw new ApiError(RATE_LIMITED, '请求过多，请稍后重试');
  }
  reads.jsonReads++;
  try {
    const bytes = await readBoundedBody(request, maximum, 15000);
    try { return JSON.parse(bytes.toString('utf8')); }
    catch { throw new ApiError(VALIDATION_ERROR, '请求不是有效的 JSON'); }
  } finally { reads.jsonReads--; }
}

export function fileErrorResponse(cause: unknown, operation: string) {
  if (isStorageFull(cause)) {
    return NextResponse.json(error('INSUFFICIENT_STORAGE', '存储空间不足，请稍后重试'), { status: 507, headers: { 'Cache-Control': 'no-store' } });
  }
  if (cause instanceof ApiError) {
    const statuses: Record<string, number> = { [NOT_FOUND]: 404, [RATE_LIMITED]: 429, REQUEST_TIMEOUT: 408, FILE_EXPIRED: 404, FILE_EXHAUSTED: 404, PAYLOAD_TOO_LARGE: 413, INSUFFICIENT_STORAGE: 507 };
    return NextResponse.json(error(cause.code, cause.message), { status: statuses[cause.code] ?? 400, headers: { 'Cache-Control': 'no-store' } });
  }
  console.error(`${operation} failed:`, cause);
  return NextResponse.json(error(INTERNAL_ERROR, '服务发生错误，请稍后重试'), { status: 500, headers: { 'Cache-Control': 'no-store' } });
}

export function attachmentDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
