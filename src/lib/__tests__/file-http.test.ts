// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fileErrorResponse, readBoundedBody, readBoundedJson } from '@/lib/file-http';

function streamed(body: ReadableStream<Uint8Array>) {
  return new Request('http://localhost/upload', { method: 'POST', body, duplex: 'half' } as RequestInit & { duplex: 'half' });
}

afterEach(() => vi.useRealTimers());

describe('file storage error responses', () => {
  it.each(['ENOSPC', 'EDQUOT', 'SQLITE_FULL'])('returns a safe 507 for wrapped %s failures', async (code) => {
    const storageError = Object.assign(new Error('private storage path'), { code });
    const response = fileErrorResponse(new Error('database query', { cause: storageError }), 'Upload');
    expect(response.status).toBe(507);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ success: false, error: { code: 'INSUFFICIENT_STORAGE', message: '存储空间不足，请稍后重试' } });
  });
});

describe('bounded file body reads', () => {
  it('handles 100000 small chunks without collecting per-chunk buffers or changing bytes', async () => {
    let count = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (count < 100000) controller.enqueue(Uint8Array.of(count++ % 256));
        else controller.close();
      },
    });
    const result = await readBoundedBody(streamed(body), 110000);
    expect(result.length).toBe(100000);
    expect(result[0]).toBe(0);
    expect(result[99999]).toBe(99999 % 256);
  });

  it('accepts a lengthless JSON stream and counts UTF-8 bytes rather than characters', async () => {
    const bytes = new TextEncoder().encode('{"value":"汉"}');
    const request = () => streamed(new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }));
    await expect(readBoundedJson(request(), bytes.length)).resolves.toEqual({ value: '汉' });
    await expect(readBoundedJson(request(), bytes.length - 1)).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
  });

  it('cancels declared and actual oversized bodies once', async () => {
    for (const declared of [false, true]) {
      const cancel = vi.fn();
      const request = streamed(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(101)); }, cancel }));
      if (declared) request.headers.set('content-length', '101');
      await expect(readBoundedBody(request, 100)).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
      expect(cancel).toHaveBeenCalledOnce();
    }
  });

  it('limits JSON reads across requests and returns the slots after a 15 second deadline', async () => {
    vi.useFakeTimers();
    const cancels = Array.from({ length: 8 }, () => vi.fn());
    const pending = cancels.map((cancel) => readBoundedJson(streamed(new ReadableStream({ cancel }))));
    const settled = Promise.allSettled(pending);
    try {
      await expect(readBoundedJson(streamed(new ReadableStream()))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      await vi.advanceTimersByTimeAsync(15000);
      expect((await settled).map((result) => result.status === 'rejected' && result.reason.code)).toEqual(Array(8).fill('REQUEST_TIMEOUT'));
      for (const cancel of cancels) expect(cancel).toHaveBeenCalledOnce();
      await expect(readBoundedJson(new Request('http://localhost', { method: 'POST', body: '{}' }))).resolves.toEqual({});
    } finally { await vi.advanceTimersByTimeAsync(15000); await settled; }
  });

  it('keeps a fixed overall deadline when a slow client keeps sending chunks', async () => {
    vi.useFakeTimers();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { streamController = controller; controller.enqueue(Uint8Array.of(1)); },
      cancel() { cancelled = true; },
    });
    const pending = readBoundedBody(streamed(body), 100);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(119000);
    streamController!.enqueue(Uint8Array.of(2));
    await vi.advanceTimersByTimeAsync(1000);
    await rejected;
    expect(cancelled).toBe(true);
  });
});
