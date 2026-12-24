import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export async function readBoundedInput(file: string, signal: AbortSignal, maxBytes: number) {
  // Bound input before decoding: a growing file or special file must not bypass stat().
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes)
      throw new Error(`expected regular file <= ${maxBytes} bytes`);
    const buf = Buffer.alloc(maxBytes + 1);
    let n = 0;
    while (n < buf.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buf, n, buf.length - n, n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    if (n > maxBytes) throw new Error(`file exceeds ${maxBytes} bytes`);
    return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n));
  } finally {
    await handle.close();
  }
}
