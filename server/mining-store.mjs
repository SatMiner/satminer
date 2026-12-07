import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Atomic snapshots for the loopback preview's single writer. */
export function createMiningStore(file) {
  const directory = dirname(file);
  let uncertain = false;
  return {
    async load() {
      try { return await readFile(file, 'utf8'); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    async persist(serialized) {
      if (uncertain) throw Object.assign(new Error('Practice store requires a restart.'), { commitUnknown: true });
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, `.ledger-${randomUUID()}.tmp`);
      let renamed = false;
      const folder = await open(directory, 'r');
      try {
        const writer = await open(temporary, 'wx', 0o600);
        try { await writer.writeFile(serialized, 'utf8'); await writer.sync(); }
        finally { await writer.close(); }
        await rename(temporary, file);
        renamed = true;
        await folder.sync();
      } catch (error) {
        if (renamed) {
          uncertain = true;
          error.commitUnknown = true;
        }
        else await unlink(temporary).catch(() => {});
        throw error;
      } finally { await folder.close().catch(() => {}); }
    },
  };
}
