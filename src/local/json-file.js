import { open } from 'node:fs/promises';
import { utf8Json } from '../wire/fields.js';

export const MAX_REGISTRY_BYTES = 8 * 1024 * 1024;
export const MAX_BUNDLE_BYTES = 128 * 1024 * 1024;

export async function readJsonFile(path, maximum) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maximum) {
      throw new Error('input must be a regular file of at most ' + maximum + ' bytes');
    }
    const readSize = Math.min(info.size + 1, maximum + 1);
    const bytes = Buffer.alloc(readSize);
    let used = 0;
    while (used < readSize) {
      const { bytesRead } = await file.read(bytes, used, readSize - used, used);
      if (bytesRead === 0) break;
      used += bytesRead;
    }
    if (used !== info.size) {
      throw new Error('input changed length during read');
    }
    return utf8Json(bytes.subarray(0, used));
  } finally {
    await file.close();
  }
}
