// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readPaste } from '@/lib/paste';
import { claimFileDownload } from '@/lib/file-share';
import { POST as create } from '../pastes/route';
import { POST as verify } from '../pastes/[id]/verify/route';
import { POST as login } from '../admin/login/route';
import { POST as upload } from '../files/route';
import { POST as download } from '../files/[id]/download/route';

vi.mock('@/lib/db', async () => await import('./database'));
vi.mock('@/lib/paste', () => ({ readPaste: vi.fn(async () => ({ content: 'original' })), createPaste: vi.fn(async () => {}) }));
vi.mock('@/lib/admin/session', () => ({ createSession: vi.fn() }));
vi.mock('@/lib/file-share', () => ({
  createFileShare: vi.fn(async () => ({ id: 'created-file' })),
  claimFileDownload: vi.fn(async () => ({ bytes: Buffer.alloc(128 * 1024, 65), fileName: 'original.txt', downloadsRemaining: null })),
}));

let folder: string;
let sequence = 0;
const context = { params: Promise.resolve({ id: 'file-or-text' }) };
const source = () => `bounded-source-${++sequence}`;
function request(body: string | ReadableStream<Uint8Array>, ip = source(), signal?: AbortSignal) {
  return new NextRequest('http://localhost/api/request', { method: 'POST', body, signal,
    headers: { 'content-type': 'application/json', 'x-real-ip': ip },
    ...(typeof body === 'string' ? {} : { duplex: 'half' }),
  });
}
async function fileRequest(ip = source()) {
  const body = new FormData();
  body.set('file', new File(['original'], 'original.txt'));
  const encoded = new Request('http://localhost/api/files', { method: 'POST', body });
  return new NextRequest(encoded.url, { method: 'POST', body: await encoded.arrayBuffer(), headers: {
    'content-type': encoded.headers.get('content-type')!, 'x-real-ip': ip,
  } });
}
function slow(ip = source()) {
  const controller = new AbortController();
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  return { request: request(body, ip, controller.signal), controller, cancel };
}
async function finish(responses: Response[]) { await Promise.all(responses.map((response) => !response.bodyUsed && response.body?.cancel())); }

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'paste-request-limits-'));
  vi.stubEnv('FILE_STORAGE_DIR', folder);
  vi.stubEnv('ENCRYPTION_KEY', 'a'.repeat(64));
  vi.stubEnv('TRUST_PROXY', 'true');
  vi.stubEnv('NEXT_PUBLIC_BASE_URL', 'https://paste.example');
  vi.clearAllMocks();
});
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); await rm(folder, { recursive: true, force: true }); });

describe('JSON request limits at public routes', () => {
  const handlers = [
    { name: 'create', run: (r: NextRequest) => create(r), maximum: 4 * 1024 * 1024 },
    { name: 'verify', run: (r: NextRequest) => verify(r, context), maximum: 8192 },
    { name: 'login', run: (r: NextRequest) => login(r), maximum: 8192 },
    { name: 'download', run: (r: NextRequest) => download(r, context), maximum: 8192 },
  ];
  it.each(handlers)('returns 400 for invalid and 413 for a lengthless oversized $name body', async ({ run, maximum }) => {
    expect((await run(request('{'))).status).toBe(400);
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(maximum + 1)); }, cancel });
    expect((await run(request(body))).status).toBe(413);
    expect(cancel).toHaveBeenCalledOnce();
  });
  it.each(handlers)('returns 408 for a slow $name body and cancels it', async ({ run }) => {
    vi.useFakeTimers();
    const input = slow();
    const pending = run(input.request);
    try {
      await vi.advanceTimersByTimeAsync(15000);
      expect((await pending).status).toBe(408);
      expect(input.cancel).toHaveBeenCalledOnce();
    } finally { input.controller.abort(); await pending; }
  });
  it('accepts a valid JSON stream without a content length', async () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode('{"password":"valid"}')); controller.close();
    } });
    expect((await verify(request(body), context)).status).toBe(200);
    expect(readPaste).toHaveBeenCalledWith('file-or-text', 'valid', expect.any(String));
    expect((await create(request('{"content":"valid"}'))).status).toBe(201);
  });
  it('limits validation before reading another body, independently of password attempts', async () => {
    const ip = source();
    for (let i = 0; i < 30; i++) expect((await verify(request('{', ip), context)).status).toBe(400);
    const input = slow(ip);
    expect((await verify(input.request, context)).status).toBe(429);
    expect(readPaste).not.toHaveBeenCalled();
    expect(input.cancel).toHaveBeenCalledOnce();
    input.controller.abort();
  });
  it('shares the eight JSON read slots across create, login, validation, and download', async () => {
    const inputs = Array.from({ length: 8 }, () => slow());
    const pending = inputs.map((input, index) => handlers[index % handlers.length].run(input.request));
    try {
      expect((await verify(request('{}'), context)).status).toBe(429);
    } finally {
      for (const input of inputs) input.controller.abort();
      await Promise.all(pending);
    }
    expect((await verify(request('{}'), context)).status).toBe(200);
  });
});

describe('trusted-source transfer limits at public routes', () => {
  it('uses the two global upload slots in direct mode despite forged forwarding headers', async () => {
    vi.stubEnv('TRUST_PROXY', 'false');
    const inputs = [slow(), slow()];
    const pending = inputs.map((input) => upload(input.request));
    try { expect((await upload(await fileRequest())).status).toBe(429); }
    finally {
      for (const input of inputs) input.controller.abort();
      await Promise.all(pending);
    }
  });
  it('lets another source upload while one source owns an upload and releases aborted requests', async () => {
    const ip = source();
    const input = slow(ip);
    const pending = upload(input.request);
    try {
      // The first route reserves its source before the asynchronous disk check.
      expect((await upload(await fileRequest(ip))).status).toBe(429);
      expect((await upload(await fileRequest())).status).toBe(201);
    } finally { input.controller.abort(); await pending; }
    expect((await upload(await fileRequest(ip))).status).toBe(201);
  });
  it('holds two downloads per source until cancellation or completion and keeps independent sources usable', async () => {
    const ip = source();
    const responses: Response[] = [];
    try {
      responses.push(await download(request('{}', ip), context), await download(request('{}', ip), context));
      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      expect((await download(request('{}', ip), context)).status).toBe(429);
      responses.push(await download(request('{}'), context));
      expect(responses[2].status).toBe(200);
      await responses[0].body!.cancel();
      responses.push(await download(request('{}', ip), context));
      expect(responses[3].status).toBe(200);
      expect(await responses[1].text()).toBe('A'.repeat(128 * 1024));
      responses.push(await download(request('{}', ip), context));
      expect(responses[4].status).toBe(200);
    } finally { await finish(responses); }
  });
  it('does not reserve a transfer while a download credential body is still arriving', async () => {
    const inputs = Array.from({ length: 4 }, () => slow());
    const pending = inputs.map((input) => download(input.request, context));
    let response: Response | undefined;
    try {
      response = await download(request('{}'), context);
      expect(response.status).toBe(200);
    } finally {
      await response?.body?.cancel();
      for (const input of inputs) input.controller.abort();
      await Promise.all(pending);
    }
  });
  it.each(['direct', 'missing trusted source'])('uses all four global downloads in %s mode', async (mode) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + (mode === 'direct' ? 60001 : 120002));
    if (mode === 'direct') vi.stubEnv('TRUST_PROXY', 'false');
    const responses: Response[] = [];
    const make = () => {
      const input = request('{}');
      if (mode !== 'direct') input.headers.delete('x-real-ip');
      return input;
    };
    try {
      for (let i = 0; i < 4; i++) responses.push(await download(make(), context));
      expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200]);
      expect((await download(make(), context)).status).toBe(429);
      await responses[0].body!.cancel();
      responses.push(await download(make(), context));
      expect(responses[4].status).toBe(200);
    } finally { await finish(responses); }
  });
  it('releases both source and global slots after decryption failure and abort', async () => {
    vi.mocked(claimFileDownload).mockRejectedValueOnce(new Error('decryption failed'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ip = source();
    const responses: Response[] = [];
    try {
      expect((await download(request('{}', ip), context)).status).toBe(500);
      const abort = new AbortController();
      responses.push(await download(request('{}', ip, abort.signal), context));
      abort.abort();
      await expect(responses[0].text()).rejects.toThrow('aborted');
      responses.push(await download(request('{}', ip), context), await download(request('{}', ip), context));
      expect(responses.slice(1).map((response) => response.status)).toEqual([200, 200]);
    } finally { await finish(responses.slice(1)); log.mockRestore(); }
  });
});
