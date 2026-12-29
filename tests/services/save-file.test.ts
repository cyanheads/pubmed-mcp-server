/**
 * @fileoverview Tests for the file-writing service, run in a real folder. Every
 * failure is checked against the folder's listing, hidden files included: a save
 * that fails leaves exactly what was there before. Faults a real volume raises only
 * when it is full or lacks hard links are injected at the `node:fs/promises` call.
 * @module tests/services/save-file.test
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Fs = typeof FsPromises;

/** Stand-ins for one test; an unset one runs the real call. */
const faults = vi.hoisted(() => ({
  link: undefined as Fs['link'] | undefined,
  open: undefined as ((real: Fs['open'], ...args: Parameters<Fs['open']>) => unknown) | undefined,
  unlink: undefined as Fs['unlink'] | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<Fs>();
  const mocked = {
    ...real,
    link: (...args: Parameters<Fs['link']>) => (faults.link ?? real.link)(...args),
    open: (...args: Parameters<Fs['open']>) =>
      faults.open ? faults.open(real.open, ...args) : real.open(...args),
    unlink: (...args: Parameters<Fs['unlink']>) => (faults.unlink ?? real.unlink)(...args),
  };
  return { ...mocked, default: mocked };
});

const { assertFolderUsable, assertNameFree, saveNewFile } = await import('@/services/save-file.js');

const bytes = (text: string) => new TextEncoder().encode(text);

/** A filesystem rejection as the runtimes raise one. */
const fsError = (code: string, syscall = 'link') =>
  Object.assign(new Error(`${code}: injected, ${syscall}`), { code, syscall, errno: -1 });

let folder: string;

/** Every entry of the folder, hidden ones included. */
const listing = () => readdirSync(folder).sort();

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'pubmed-save-test-')));
});

afterEach(() => {
  faults.link = undefined;
  faults.open = undefined;
  faults.unlink = undefined;
  if (existsSync(folder)) chmodSync(folder, 0o700);
  rmSync(folder, { recursive: true, force: true });
});

/** Whether the test volume reads two spellings of a name as one file. */
function volumeFolds(stored: string, asked: string): boolean {
  const probe = mkdtempSync(join(tmpdir(), 'pubmed-save-probe-'));
  try {
    writeFileSync(join(probe, stored), '');
    return existsSync(join(probe, asked));
  } finally {
    rmSync(probe, { recursive: true });
  }
}

describe('assertFolderUsable', () => {
  it('accepts a writable folder, and a link to one', async () => {
    mkdirSync(join(folder, 'real'));
    symlinkSync(join(folder, 'real'), join(folder, 'linked'));
    await expect(assertFolderUsable(join(folder, 'real'))).resolves.toBeUndefined();
    await expect(assertFolderUsable(join(folder, 'linked'))).resolves.toBeUndefined();
  });

  it('names a missing folder and does not create it', async () => {
    const missing = join(folder, 'unmounted', 'Papers');
    await expect(assertFolderUsable(missing)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ConfigurationError,
      message: `Cannot save into ${missing}: the folder does not exist.`,
      data: { reason: 'save_dir_unusable', path: missing },
      literals: [missing],
    });
    expect(listing()).toEqual([]);
  });

  it('refuses a path that is a file, and one under a file', async () => {
    const file = join(folder, 'notes.txt');
    writeFileSync(file, 'x');
    for (const path of [file, join(file, 'Papers')]) {
      await expect(assertFolderUsable(path)).rejects.toMatchObject({
        message: `Cannot save into ${path}: it is not a folder.`,
        data: { reason: 'save_dir_unusable', path },
      });
    }
  });

  it.skipIf(process.getuid?.() === 0)('refuses a folder it may not write to', async () => {
    chmodSync(folder, 0o500);
    await expect(assertFolderUsable(folder)).rejects.toMatchObject({
      message: `Cannot save into ${folder}: this server is not allowed to write there.`,
      data: { reason: 'save_dir_unusable', path: folder },
    });
  });
});

describe('assertNameFree', () => {
  it('passes a name nothing holds', async () => {
    writeFileSync(join(folder, 'other.pdf'), 'x');
    await expect(assertNameFree(folder, 'paper.pdf')).resolves.toBeUndefined();
  });

  it.each([
    ['a file', (path: string) => writeFileSync(path, 'mine')],
    ['a folder', (path: string) => mkdirSync(path)],
    ['a link', (path: string) => symlinkSync(join(folder, 'nowhere'), path)],
  ])('refuses a name held by %s', async (kind, hold) => {
    const path = join(folder, 'paper.pdf');
    hold(path);
    await expect(assertNameFree(folder, 'paper.pdf')).rejects.toMatchObject({
      code: JsonRpcErrorCode.Conflict,
      message: `${path} is already ${kind}, and an existing file is never replaced. Nothing was saved.`,
      data: { reason: 'file_exists', path },
      literals: [path],
    });
  });

  it.runIf(volumeFolds('Paper.pdf', 'pAPER.PDF'))(
    'refuses another case of a held name where the volume reads both as one',
    async () => {
      writeFileSync(join(folder, 'Paper.pdf'), 'mine');
      await expect(assertNameFree(folder, 'pAPER.PDF')).rejects.toMatchObject({
        data: { reason: 'file_exists' },
      });
    },
  );

  it.runIf(volumeFolds('Mu\u0308ller.pdf', 'M\u00fcller.pdf'))(
    'refuses another Unicode form of a held name where the volume reads both as one',
    async () => {
      writeFileSync(join(folder, 'Mu\u0308ller.pdf'), 'mine');
      await expect(assertNameFree(folder, 'M\u00fcller.pdf')).rejects.toMatchObject({
        data: { reason: 'file_exists' },
      });
    },
  );

  it('reports a name too long for the volume as a name to change, not a folder to fix', async () => {
    await expect(assertNameFree(folder, `${'x'.repeat(300)}.pdf`)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('too long'),
      data: { reason: 'invalid_filename' },
    });
  });
});

describe('saveNewFile', () => {
  it('writes the chunks in order, returns what fill returned, and leaves only the file', async () => {
    writeFileSync(join(folder, 'other.pdf'), 'mine');
    let during: string[] = [];
    const result = await saveNewFile(folder, 'paper.pdf', async (write) => {
      await write(bytes('one '));
      await write(bytes('two'));
      during = listing();
      return 7;
    });

    expect(result).toBe(7);
    expect(readFileSync(join(folder, 'paper.pdf'), 'utf8')).toBe('one two');
    expect(listing()).toEqual(['other.pdf', 'paper.pdf']);
    // Until the bytes are complete they sit under a hidden name of their own.
    expect(during).toEqual([
      expect.stringMatching(/^\.pubmed-save-[0-9a-f-]{36}\.part$/),
      'other.pdf',
    ]);
  });

  it('saves under a name at the 255-byte limit', async () => {
    const filename = `${'x'.repeat(251)}.pdf`;
    await saveNewFile(folder, filename, (write) => write(bytes('x')));
    expect(listing()).toEqual([filename]);
  });

  it('passes a failure of fill through as it came and leaves no file', async () => {
    writeFileSync(join(folder, 'other.pdf'), 'mine');
    const failure = new Error('the download broke');
    await expect(
      saveNewFile(folder, 'paper.pdf', async (write) => {
        await write(bytes('half'));
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(listing()).toEqual(['other.pdf']);
  });

  /** A dropped connection carries an errno and a syscall too, and says nothing about the folder. */
  it('never blames the folder for a network error out of fill', async () => {
    const reset = fsError('ECONNRESET', 'read');
    await expect(saveNewFile(folder, 'paper.pdf', () => Promise.reject(reset))).rejects.toBe(reset);
    expect(listing()).toEqual([]);
  });

  it('leaves no file when the caller cancels as the last byte lands', async () => {
    const caller = new AbortController();
    const reason = new DOMException('The user cancelled.', 'AbortError');
    await expect(
      saveNewFile(
        folder,
        'paper.pdf',
        async (write) => {
          await write(bytes('whole'));
          caller.abort(reason);
        },
        caller.signal,
      ),
    ).rejects.toBe(reason);
    expect(listing()).toEqual([]);
  });

  describe('a name taken while the file was being written', () => {
    it.each([
      ['a file', (path: string) => writeFileSync(path, 'mine')],
      ['a folder', (path: string) => mkdirSync(path)],
      ['a link to nowhere', (path: string) => symlinkSync(join(folder, 'nowhere'), path)],
    ])('keeps %s that took it', async (_kind, hold) => {
      const path = join(folder, 'paper.pdf');
      await expect(
        saveNewFile(folder, 'paper.pdf', async (write) => {
          await write(bytes('new'));
          hold(path);
        }),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.Conflict,
        message: `${path} is already taken, and an existing file is never replaced. Nothing was saved.`,
        data: { reason: 'file_exists', path },
      });
      expect(listing()).toEqual(['paper.pdf']);
      expect(existsSync(join(folder, 'nowhere'))).toBe(false);
    });

    it('does not change the bytes of the file that took it', async () => {
      const path = join(folder, 'paper.pdf');
      await expect(
        saveNewFile(folder, 'paper.pdf', async (write) => {
          await write(bytes('new'));
          writeFileSync(path, 'mine');
        }),
      ).rejects.toMatchObject({ data: { reason: 'file_exists' } });
      expect(readFileSync(path, 'utf8')).toBe('mine');
    });

    it.each([
      ['with hard links', undefined],
      ['without hard links', () => Promise.reject(fsError('ENOTSUP'))],
    ])('lets one of several concurrent saves win, whole, %s', async (_volume, link) => {
      faults.link = link;
      const contents = ['a', 'b', 'c'].map((letter) => letter.repeat(200_000));
      const outcomes = await Promise.allSettled(
        contents.map((text) =>
          saveNewFile(folder, 'paper.pdf', async (write) => {
            for (let at = 0; at < text.length; at += 50_000) {
              await write(bytes(text.slice(at, at + 50_000)));
            }
          }),
        ),
      );

      const winner = outcomes.findIndex((outcome) => outcome.status === 'fulfilled');
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
        'fulfilled',
        'rejected',
        'rejected',
      ]);
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') {
          expect(outcome.reason).toMatchObject({ data: { reason: 'file_exists' } });
        }
      }
      expect(readFileSync(join(folder, 'paper.pdf'), 'utf8')).toBe(contents[winner]);
      expect(listing()).toEqual(['paper.pdf']);
    });
  });

  describe('a folder that stops taking the file', () => {
    /** Real handles whose `method` fails with `code` from its `nth` call on. */
    const failing = (method: 'writeFile' | 'sync' | 'close', code: string, nth = 1) =>
      (async (real: Fs['open'], ...args: Parameters<Fs['open']>) => {
        const handle = await real(...args);
        let calls = 0;
        const run = handle[method].bind(handle) as (...given: unknown[]) => Promise<void>;
        Object.defineProperty(handle, method, {
          value: async (...given: unknown[]) => {
            calls++;
            if (calls < nth) return run(...given);
            // A close that reports a lost write has still closed the file.
            if (method === 'close') await run();
            throw fsError(code, method);
          },
        });
        return handle;
      }) satisfies NonNullable<typeof faults.open>;

    it.each([
      ['writeFile', 'ENOSPC', 'its volume is full'],
      ['writeFile', 'EIO', 'its drive reported an input/output error'],
      ['sync', 'EDQUOT', 'its disk quota is used up'],
      ['close', 'ENOSPC', 'its volume is full'],
      ['writeFile', 'EMFILE', 'the system reported EMFILE'],
    ] as const)('reports %s failing with %s and leaves no file', async (method, code, cause) => {
      faults.open = failing(method, code, method === 'writeFile' ? 2 : 1);
      await expect(
        saveNewFile(folder, 'paper.pdf', async (write) => {
          await write(bytes('one'));
          await write(bytes('two'));
        }),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ConfigurationError,
        message: `Cannot save into ${folder}: ${cause}.`,
        data: { reason: 'save_dir_unusable', path: folder },
      });
      expect(listing()).toEqual([]);
    });

    it('reports a folder deleted mid-download, and does not bring it back', async () => {
      await expect(
        saveNewFile(folder, 'paper.pdf', async (write) => {
          await write(bytes('half'));
          rmSync(folder, { recursive: true });
        }),
      ).rejects.toMatchObject({
        message: `Cannot save into ${folder}: the folder does not exist.`,
        data: { reason: 'save_dir_unusable', path: folder },
      });
      expect(existsSync(folder)).toBe(false);
    });

    it('touches nothing in another folder put in its place mid-download', async () => {
      const moved = `${folder}-moved`;
      try {
        await expect(
          saveNewFile(folder, 'paper.pdf', async (write) => {
            await write(bytes('half'));
            renameSync(folder, moved);
            mkdirSync(folder);
            writeFileSync(join(folder, 'other.pdf'), 'mine');
          }),
        ).rejects.toMatchObject({ data: { reason: 'save_dir_unusable' } });
        expect(listing()).toEqual(['other.pdf']);
      } finally {
        rmSync(moved, { recursive: true, force: true });
      }
    });

    it('fails before fill runs when the temporary file cannot be made', async () => {
      faults.open = () => Promise.reject(fsError('EROFS', 'open'));
      const fill = vi.fn();
      await expect(saveNewFile(folder, 'paper.pdf', fill)).rejects.toMatchObject({
        message: `Cannot save into ${folder}: its volume is read-only.`,
      });
      expect(fill).not.toHaveBeenCalled();
    });

    it('keeps the outcome when the temporary file cannot be removed', async () => {
      faults.unlink = () => Promise.reject(fsError('EPERM', 'unlink'));
      await expect(
        saveNewFile(folder, 'paper.pdf', async (write) => {
          await write(bytes('whole'));
          return 'saved';
        }),
      ).resolves.toBe('saved');
      expect(readFileSync(join(folder, 'paper.pdf'), 'utf8')).toBe('whole');

      const failure = new Error('the download broke');
      await expect(saveNewFile(folder, 'second.pdf', () => Promise.reject(failure))).rejects.toBe(
        failure,
      );
      expect(listing()).not.toContain('second.pdf');
    });
  });

  it('reports a name the volume cannot store as a name to change', async () => {
    faults.link = () => Promise.reject(fsError('EILSEQ'));
    faults.open = (real, path, flags) =>
      String(path).endsWith('paper.pdf')
        ? Promise.reject(fsError('EILSEQ', 'open'))
        : real(path, flags);
    await expect(
      saveNewFile(folder, 'paper.pdf', (write) => write(bytes('x'))),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('a character that volume cannot store'),
      data: { reason: 'invalid_filename' },
    });
    expect(listing()).toEqual([]);
  });

  describe('on a volume without hard links', () => {
    beforeEach(() => {
      faults.link = () => Promise.reject(fsError('ENOTSUP'));
    });

    it('saves the whole file and leaves only it', async () => {
      const text = 'whole '.repeat(50_000);
      await saveNewFile(folder, 'paper.pdf', (write) => write(bytes(text)));
      expect(readFileSync(join(folder, 'paper.pdf'), 'utf8')).toBe(text);
      expect(listing()).toEqual(['paper.pdf']);
    });

    it.each([
      ['a file', (path: string) => writeFileSync(path, 'mine')],
      ['a link to nowhere', (path: string) => symlinkSync(join(folder, 'nowhere'), path)],
    ])('keeps %s that took the name', async (_kind, hold) => {
      const path = join(folder, 'paper.pdf');
      await expect(
        saveNewFile(folder, 'paper.pdf', async (write) => {
          await write(bytes('new'));
          hold(path);
        }),
      ).rejects.toMatchObject({ data: { reason: 'file_exists', path } });
      expect(listing()).toEqual(['paper.pdf']);
      expect(existsSync(join(folder, 'nowhere'))).toBe(false);
    });

    /** The handle that writes the copy, its second write running `midway` in place of writing. */
    const copyFailing =
      (midway: () => void): NonNullable<typeof faults.open> =>
      async (real, path, flags) => {
        const handle = await real(path, flags);
        if (String(path).endsWith('.part')) return handle;
        let calls = 0;
        const write = handle.writeFile.bind(handle);
        Object.defineProperty(handle, 'writeFile', {
          value: async (chunk: Uint8Array) => {
            calls++;
            if (calls === 1) return write(chunk);
            midway();
            throw fsError('ENOSPC', 'write');
          },
        });
        return handle;
      };

    const twoChunks = 'x'.repeat(100_000);

    it('removes its own part-written copy when the volume fills up', async () => {
      let during: string[] = [];
      faults.open = copyFailing(() => {
        during = listing();
      });
      await expect(
        saveNewFile(folder, 'paper.pdf', (write) => write(bytes(twoChunks))),
      ).rejects.toMatchObject({
        message: `Cannot save into ${folder}: its volume is full.`,
        data: { reason: 'save_dir_unusable' },
      });
      expect(during).toContain('paper.pdf');
      expect(listing()).toEqual([]);
    });

    it('keeps a file someone moved over the part-written copy', async () => {
      const path = join(folder, 'paper.pdf');
      writeFileSync(join(folder, 'incoming.pdf'), 'mine');
      faults.open = copyFailing(() => renameSync(join(folder, 'incoming.pdf'), path));
      await expect(
        saveNewFile(folder, 'paper.pdf', (write) => write(bytes(twoChunks))),
      ).rejects.toMatchObject({ data: { reason: 'save_dir_unusable' } });
      expect(readFileSync(path, 'utf8')).toBe('mine');
      expect(listing()).toEqual(['paper.pdf']);
    });

    /** The handle that writes the copy, its `close()` running `midway`, then closing and rejecting. */
    const closeFailing =
      (midway: () => void = () => {}): NonNullable<typeof faults.open> =>
      async (real, path, flags) => {
        const handle = await real(path, flags);
        if (String(path).endsWith('.part')) return handle;
        const close = handle.close.bind(handle);
        Object.defineProperty(handle, 'close', {
          value: async () => {
            midway();
            await close();
            throw fsError('EIO', 'close');
          },
        });
        return handle;
      };

    it('removes its finished copy when closing it fails, so the name is free again', async () => {
      const save = () => saveNewFile(folder, 'paper.pdf', (write) => write(bytes(twoChunks)));
      faults.open = closeFailing();
      await expect(save()).rejects.toMatchObject({
        message: `Cannot save into ${folder}: its drive reported an input/output error.`,
        data: { reason: 'save_dir_unusable' },
      });
      expect(listing()).toEqual([]);

      faults.open = undefined;
      await save();
      expect(readFileSync(join(folder, 'paper.pdf'), 'utf8')).toBe(twoChunks);
    });

    it('keeps a file someone moved over the finished copy before closing it failed', async () => {
      const path = join(folder, 'paper.pdf');
      writeFileSync(join(folder, 'incoming.pdf'), 'mine');
      faults.open = closeFailing(() => renameSync(join(folder, 'incoming.pdf'), path));
      await expect(
        saveNewFile(folder, 'paper.pdf', (write) => write(bytes(twoChunks))),
      ).rejects.toMatchObject({ data: { reason: 'save_dir_unusable' } });
      expect(readFileSync(path, 'utf8')).toBe('mine');
      expect(listing()).toEqual(['paper.pdf']);
    });

    it('leaves nothing when the caller cancels during the copy', async () => {
      const caller = new AbortController();
      const reason = new DOMException('The user cancelled.', 'AbortError');
      faults.open = copyFailing(() => caller.abort(reason));
      await expect(
        saveNewFile(folder, 'paper.pdf', (write) => write(bytes(twoChunks)), caller.signal),
      ).rejects.toBe(reason);
      expect(listing()).toEqual([]);
    });
  });
});
