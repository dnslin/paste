import { ApiError, RATE_LIMITED } from '@/lib/api-response';

type TransferKind = 'upload' | 'download';
type Release = () => void;
const limits: Record<TransferKind, number> = { upload: 1, download: 2 };
const globalSources = globalThis as unknown as { fileTransferSources?: Record<TransferKind, Map<string, number>> };
const sources = globalSources.fileTransferSources ??= { upload: new Map(), download: new Map() };

export async function reserveFileTransfer(source: string, kind: TransferKind, reserve: () => Release | Promise<Release>): Promise<Release> {
  const counts = sources[kind];
  const track = source !== 'direct';
  if (track) {
    const count = counts.get(source) ?? 0;
    if (count >= limits[kind]) throw new ApiError(RATE_LIMITED, '传输请求过多，请稍后重试');
    counts.set(source, count + 1);
  }
  let released = false;
  let releaseGlobal: Release | undefined;
  const release = () => {
    if (released) return;
    released = true;
    releaseGlobal?.();
    if (track) {
      const count = counts.get(source)! - 1;
      if (count === 0) counts.delete(source);
      else counts.set(source, count);
    }
  };
  try {
    releaseGlobal = await reserve();
    return release;
  } catch (cause) { release(); throw cause; }
}
