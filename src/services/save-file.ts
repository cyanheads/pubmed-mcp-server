/**
 * @fileoverview Writes a new file into a folder the user already keeps files in.
 * The one rule behind every step: nothing in the folder is replaced or deleted
 * except what this call itself created. The bytes go to a hidden temporary file
 * first and take the requested name only once they are complete, by an operation
 * that fails when the name is taken, so a failed call leaves the folder as it was.
 *
 * Failures carry a `data.reason` a tool declares: `save_dir_unusable`,
 * `file_exists`, and `invalid_filename` for a name the volume itself refuses.
 * @module src/services/save-file
 */

import { randomUUID } from 'node:crypto';
import { type BigIntStats, constants, createReadStream, type Stats } from 'node:fs';
import { access, link, lstat, open, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import {
  configurationError,
  conflict,
  type McpError,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { logger, requestContextService } from '@cyanheads/mcp-ts-core/utils';

/** Appends one chunk to the file being written. Rejects with `save_dir_unusable` when it cannot. */
export type WriteChunk = (chunk: Uint8Array) => Promise<void>;

/** What each errno means for the folder, as the end of "Cannot save into <folder>: …". */
const FOLDER_CAUSES: ReadonlyMap<string, string> = new Map([
  ['ENOENT', 'the folder does not exist'],
  ['ENOTDIR', 'it is not a folder'],
  ['EACCES', 'this server is not allowed to write there'],
  ['EPERM', 'this server is not allowed to write there'],
  ['EROFS', 'its volume is read-only'],
  ['ENOSPC', 'its volume is full'],
  ['EDQUOT', 'its disk quota is used up'],
  ['EIO', 'its drive reported an input/output error'],
]);

/** The errno of a filesystem rejection, `undefined` for any other error. */
function errnoOf(error: unknown): string | undefined {
  if (!(error instanceof Error) || !('syscall' in error)) return;
  const { code } = error as NodeJS.ErrnoException;
  return typeof code === 'string' ? code : undefined;
}

function folderUnusable(folder: string, cause: string, error?: unknown): McpError {
  return configurationError(
    `Cannot save into ${folder}: ${cause}.`,
    { reason: 'save_dir_unusable', path: folder },
    { literals: [folder], ...(error !== undefined && { cause: error }) },
  );
}

/**
 * A filesystem rejection as the failure the caller is told about: a name the
 * volume refuses, or a folder that cannot be written. Any other error is returned
 * as it came.
 */
function saveFailure(folder: string, error: unknown): unknown {
  const errno = errnoOf(error);
  if (errno === undefined) return error;
  if (errno === 'ENAMETOOLONG' || errno === 'EILSEQ') {
    return validationError(
      errno === 'EILSEQ'
        ? `The volume holding ${folder} refused the file name: it holds a character that volume cannot store. Use letters, digits, spaces, dots, and hyphens.`
        : `The volume holding ${folder} refused the file name: it is too long there. Shorten it.`,
      { reason: 'invalid_filename' },
      { cause: error, literals: [folder] },
    );
  }
  return folderUnusable(folder, FOLDER_CAUSES.get(errno) ?? `the system reported ${errno}`, error);
}

/** Awaits a filesystem call, rejecting with its {@link saveFailure}. */
async function inFolder<T>(folder: string, call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error: unknown) {
    throw saveFailure(folder, error);
  }
}

/** What holds a taken name, as it reads in "<path> is already …". */
function kindOf(entry: Stats): string {
  if (entry.isFile()) return 'a file';
  if (entry.isDirectory()) return 'a folder';
  if (entry.isSymbolicLink()) return 'a link';
  return 'taken';
}

function nameTaken(path: string, kind: string, error?: unknown): McpError {
  return conflict(
    `${path} is already ${kind}, and an existing file is never replaced. Nothing was saved.`,
    { reason: 'file_exists', path },
    { literals: [path], ...(error !== undefined && { cause: error }) },
  );
}

/**
 * Checks that `folder` is a folder this process may create files in. It is never
 * created: a missing one can be the mount point of a drive that is not plugged in,
 * and a folder made there would hide the file on the disk under it.
 */
export async function assertFolderUsable(folder: string): Promise<void> {
  const found = await inFolder(folder, stat(folder));
  if (!found.isDirectory()) throw folderUnusable(folder, 'it is not a folder');
  await inFolder(folder, access(folder, constants.W_OK | constants.X_OK));
}

/**
 * Checks that nothing in `folder` holds `filename`, so a taken name fails before
 * any download. The volume decides what counts as the same name, so another case or
 * Unicode form is caught where it treats them as one. `lstat`, because `stat` reports
 * a link to nowhere as a free name. {@link saveNewFile} still refuses a name taken
 * after this answer.
 */
export async function assertNameFree(folder: string, filename: string): Promise<void> {
  const path = join(folder, filename);
  let holder: Stats;
  try {
    holder = await lstat(path);
  } catch (error: unknown) {
    if (errnoOf(error) === 'ENOENT') return;
    throw saveFailure(folder, error);
  }
  throw nameTaken(path, kindOf(holder));
}

/**
 * Removes a file this call created. A folder that went away took the file with it;
 * any other failure is logged, since it must not replace the outcome of the save.
 */
async function removeOwn(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error: unknown) {
    if (errnoOf(error) === 'ENOENT') return;
    logger.warning(
      'Could not remove a file left by an interrupted save.',
      requestContextService.createRequestContext({
        operation: 'SaveFileCleanup',
        additionalContext: { path, errno: errnoOf(error) },
      }),
    );
  }
}

/**
 * Copies `source` to a `target` this call creates, for a volume without hard links.
 * Not `fs.copyFile`: whether that removes a copy cut short by a full disk depends on
 * the runtime and the platform. After a failure the copy is removed only while the name
 * still leads to the file opened here, so a file someone moved over it stays. Which file
 * that is comes from its handle, read as late as it can be: exFAT gives a file another
 * inode with its first bytes, and a handle that failed to close no longer says. (#392)
 */
async function copyToNewName(source: string, target: string, signal?: AbortSignal): Promise<void> {
  const file = await open(target, 'wx');
  let finished: BigIntStats | undefined;
  try {
    for await (const chunk of createReadStream(source, { ...(signal && { signal }) })) {
      await file.writeFile(chunk);
    }
    await file.sync();
    finished = await file.stat({ bigint: true });
    await file.close();
  } catch (error: unknown) {
    const [own, holder] = await Promise.all([
      finished ?? file.stat({ bigint: true }),
      lstat(target, { bigint: true }),
    ]).catch(() => []);
    await file.close().catch(() => undefined);
    if (own && holder?.dev === own.dev && holder.ino === own.ino) await removeOwn(target);
    throw error;
  }
}

/**
 * Gives the finished `temporary` file its name. A hard link is the only portable way
 * to do that in one step that fails on a taken name; a rename replaces the file that
 * holds it. A volume without hard links (exFAT, some network shares) gets a copy
 * under the same condition.
 */
async function place(
  temporary: string,
  folder: string,
  filename: string,
  signal?: AbortSignal,
): Promise<void> {
  const target = join(folder, filename);
  try {
    await link(temporary, target);
    return;
  } catch (error: unknown) {
    const errno = errnoOf(error);
    if (errno === 'EEXIST') throw nameTaken(target, 'taken', error);
    if (errno === undefined || errno === 'ENOENT') throw saveFailure(folder, error);
  }
  try {
    await copyToNewName(temporary, target, signal);
  } catch (error: unknown) {
    signal?.throwIfAborted();
    throw errnoOf(error) === 'EEXIST'
      ? nameTaken(target, 'taken', error)
      : saveFailure(folder, error);
  }
}

/**
 * Writes a new file named `filename` in `folder` and returns what `fill` returned.
 * `fill` receives the function that appends to the file and rejects to abandon it:
 * the name appears in the folder only after `fill` has resolved, the bytes are on
 * disk, and `signal` has not aborted. Rejects with `file_exists` when the name was
 * taken meanwhile, and with `save_dir_unusable` when the folder stops accepting
 * writes; an error of `fill` itself, and the caller's own abort reason, pass through.
 */
export async function saveNewFile<T>(
  folder: string,
  filename: string,
  fill: (write: WriteChunk) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  // A fixed-length name, so a target at the volume's limit cannot overflow it.
  const temporary = join(folder, `.pubmed-save-${randomUUID()}.part`);
  const file = await inFolder(folder, open(temporary, 'wx'));
  try {
    let result: T;
    try {
      result = await fill((chunk) => inFolder(folder, file.writeFile(chunk)));
      // A volume that allocates late reports a full disk here rather than on the write.
      await inFolder(folder, file.sync());
    } catch (error: unknown) {
      await file.close().catch(() => undefined);
      throw error;
    }
    await inFolder(folder, file.close());
    signal?.throwIfAborted();
    await place(temporary, folder, filename, signal);
    return result;
  } finally {
    await removeOwn(temporary);
  }
}
