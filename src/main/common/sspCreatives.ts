/*
 * Copyright (c) 2026 Xibo Signage Ltd
 *
 * Xibo - Digital Signage - https://xibosignage.com
 *
 * This file is part of Xibo.
 *
 * Xibo is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * any later version.
 *
 * Xibo is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with Xibo.  If not, see <http://www.gnu.org/licenses/>.
 */

/**
 * The local cache of SSP creatives.
 *
 * Creatives are saved in the library as `axe_<CreativeId>`, or `axe_<last part of the URL>`, and
 * played from there once they are on disk. As in the Windows player, a video also gets its MIME
 * subtype as an extension (`axe_<CreativeId>.mp4`): the layout renderer only plays a video whose
 * URL ends in an extension it knows. Until then the ad streams from the SSP as before.
 *
 * The file's modified time is its "last used" time, so it survives a restart without a database.
 * A creative not used for a week is deleted, and when the disk runs low the least recently used
 * creatives are deleted first.
 */
import fs from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';

export const CREATIVE_PREFIX = 'axe_';

// Kept for a week after it was last used.
export const CREATIVE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

// Below this much free space, creatives are deleted before another is downloaded.
export const MIN_FREE_BYTES = 500 * 1024 * 1024;
export const MIN_FREE_RATIO = 0.05;

// A creative comes from a third party, so a download is stopped if it grows past this, or is still
// going after this long. A slow or endless download would otherwise fill the disk, or hold up every
// other creative in the queue. 500 MB is far above a signage video; 30 minutes lets a creative that
// size finish on a slow (about 2.5 Mbit/s) connection.
export const MAX_CREATIVE_BYTES = 500 * 1024 * 1024;
export const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

// How often the queue looks again while CMS files are downloading.
const WAIT_FOR_REQUIRED_FILES_MS = 5000;

// The longest name kept from a CreativeId or URL, so a long one cannot make an invalid path.
const MAX_NAME_LENGTH = 100;

let isRequiredFilesDownloading = false;

/**
 * Set while CMS required files are downloading. SSP creatives wait until it is cleared,
 * so they never take a connection from content the CMS scheduled.
 */
export function setRequiredFilesDownloading(value: boolean) {
  isRequiredFilesDownloading = value;
}

/**
 * Makes a CreativeId or the last part of a URL safe to use as a file name.
 * Anything other than letters, digits, dot, dash and underscore becomes an underscore.
 */
export function safeName(name: string): string {
  return name
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, MAX_NAME_LENGTH);
}

/**
 * The last part of a URL's path, without its query string. Empty if there is none.
 */
export function lastPartOfUrl(url: string): string {
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    path = url.split(/[?#]/)[0];
  }

  const last = path.split('/').filter(part => part !== '').pop() ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

export type CreativeNameOptions = {
  // The ad's xiboFileScheme: 'creativeId' (the default) or 'fileName'.
  fileScheme: string;
  url: string;
  creativeId?: string | null;
  // The creative's MIME type, for example 'video/mp4'. A video gets its subtype as an extension.
  mimeType?: string | null;
};

/**
 * The file name a creative is saved as:
 * - fileName scheme, or no CreativeId: `axe_<last part of the URL>`
 * - otherwise `axe_<CreativeId>`
 *
 * A video whose name has no extension gets its MIME subtype as one, for example
 * `axe_<CreativeId>.mp4`, as the Windows player does (Ad.GetFileName(), ExchangeManager.Prefetch()).
 *
 * Returns null when there is nothing to name it by.
 */
export function creativeFileName(options: CreativeNameOptions): string | null {
  const creativeId = options.creativeId == null ? '' : String(options.creativeId).trim();

  let name: string;
  if (options.fileScheme === 'fileName' || creativeId === '' || creativeId === 'none') {
    name = safeName(lastPartOfUrl(options.url));
    if (name === '') {
      return null;
    }
  } else {
    name = safeName(creativeId);
  }

  const [type, subtype] = String(options.mimeType ?? '').trim().toLowerCase().split('/');
  if (type === 'video' && subtype && !name.includes('.')) {
    name += '.' + safeName(subtype);
  }

  return CREATIVE_PREFIX + name;
}

export type DownloadLimits = {
  maxBytes?: number;
  timeoutMs?: number;
};

export type DownloadFn = (url: string, tempPath: string, limits?: DownloadLimits) => Promise<unknown>;

export type DiskSpace = { free: number; total: number };

export type CreativeCacheOptions = {
  now?: () => number;
  diskSpace?: (dir: string) => Promise<DiskSpace>;
  waitMs?: number;
};

async function statfsSpace(dir: string): Promise<DiskSpace> {
  const stats = await fs.promises.statfs(dir);
  return { free: stats.bsize * stats.bavail, total: stats.bsize * stats.blocks };
}

export class SspCreativeCache {
  private readonly libraryDir: () => string;
  private readonly download: DownloadFn;
  private readonly now: () => number;
  private readonly diskSpace: (dir: string) => Promise<DiskSpace>;
  private readonly waitMs: number;

  private readonly queue: { url: string; name: string }[] = [];
  private readonly queued = new Set<string>();
  private running: Promise<void> | null = null;

  constructor(libraryDir: () => string, download: DownloadFn, options: CreativeCacheOptions = {}) {
    this.libraryDir = libraryDir;
    this.download = download;
    this.now = options.now ?? Date.now;
    this.diskSpace = options.diskSpace ?? statfsSpace;
    this.waitMs = options.waitMs ?? WAIT_FOR_REQUIRED_FILES_MS;
  }

  private pathOf(name: string): string {
    return join(this.libraryDir(), name);
  }

  has(name: string): boolean {
    return fs.existsSync(this.pathOf(name));
  }

  /**
   * Marks a creative as used now, which restarts its week.
   */
  touch(name: string) {
    const date = new Date(this.now());
    try {
      fs.utimesSync(this.pathOf(name), date, date);
    } catch (e) {
      console.debug('[SspCreativeCache] Could not mark ' + name + ' as used: ' + (e as Error).message);
    }
  }

  /**
   * Queues a creative to download, unless it is on disk or already queued.
   * Downloads run one at a time, and wait while CMS files are downloading.
   */
  enqueue(url: string, name: string): boolean {
    if (this.queued.has(name) || this.has(name)) {
      return false;
    }

    this.queued.add(name);
    this.queue.push({ url, name });
    console.debug('[SspCreativeCache] Queued ' + name, { url, queueLength: this.queue.length });

    void this.run();
    return true;
  }

  /**
   * Works through the queue. Resolves once it is empty.
   */
  run(): Promise<void> {
    if (this.running === null) {
      this.running = this.work().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async work() {
    while (this.queue.length > 0) {
      while (isRequiredFilesDownloading) {
        await new Promise(resolve => setTimeout(resolve, this.waitMs));
      }

      const item = this.queue.shift() as { url: string; name: string };
      try {
        await this.downloadOne(item.url, item.name);
      } finally {
        this.queued.delete(item.name);
      }
    }
  }

  private async downloadOne(url: string, name: string) {
    if (this.has(name)) {
      return;
    }

    if (!(await this.freeSpace())) {
      console.error('[SspCreativeCache] Not enough disk space to download ' + name);
      return;
    }

    const path = this.pathOf(name);
    const tempPath = `${path}.${randomUUID()}.part`;

    try {
      console.log('[SspCreativeCache] Downloading ' + name + ' from ' + url);
      await this.download(url, tempPath, { maxBytes: MAX_CREATIVE_BYTES, timeoutMs: DOWNLOAD_TIMEOUT_MS });
      await fs.promises.rename(tempPath, path);
      this.touch(name);
      console.log('[SspCreativeCache] Downloaded ' + name);
    } catch (e) {
      console.error('[SspCreativeCache] Failed to download ' + name + ': ' + (e as Error).message);
      await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Every creative on disk, least recently used first. Partial downloads are left out unless asked
   * for: one left behind by a crash or power cut is cleared by the weekly rule, and one still
   * downloading has a fresh modified time, so it is not.
   */
  private list(includePartial = false): { name: string; usedAt: number }[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.libraryDir());
    } catch {
      return [];
    }

    return names
      .filter(name => name.startsWith(CREATIVE_PREFIX) && (includePartial || !name.endsWith('.part')))
      .map(name => {
        try {
          const stat = fs.statSync(this.pathOf(name));
          return stat.isFile() ? { name, usedAt: stat.mtimeMs } : null;
        } catch {
          return null;
        }
      })
      .filter((item): item is { name: string; usedAt: number } => item !== null)
      .sort((a, b) => a.usedAt - b.usedAt);
  }

  private remove(name: string): boolean {
    try {
      fs.unlinkSync(this.pathOf(name));
      console.debug('[SspCreativeCache] Deleted ' + name);
      return true;
    } catch (e) {
      console.warn('[SspCreativeCache] Could not delete ' + name + ': ' + (e as Error).message);
      return false;
    }
  }

  /**
   * Deletes creatives, and partial downloads, not used for a week.
   *
   * @return the names deleted
   */
  sweep(): string[] {
    const cutoff = this.now() - CREATIVE_RETENTION_MS;
    return this.list(true)
      .filter(item => item.usedAt < cutoff)
      .filter(item => this.remove(item.name))
      .map(item => item.name);
  }

  /**
   * When free space is low, deletes creatives, least recently used first, until it is not.
   *
   * @return true if there is enough free space afterwards
   */
  async freeSpace(): Promise<boolean> {
    const dir = this.libraryDir();
    let space: DiskSpace;
    try {
      space = await this.diskSpace(dir);
    } catch (e) {
      console.warn('[SspCreativeCache] Could not read disk space: ' + (e as Error).message);
      return true;
    }

    const needed = Math.max(MIN_FREE_BYTES, space.total * MIN_FREE_RATIO);
    if (space.free >= needed) {
      return true;
    }

    console.info('[SspCreativeCache] Low disk space, deleting least recently used creatives', {
      free: space.free,
      needed,
    });

    for (const item of this.list()) {
      this.remove(item.name);
      space = await this.diskSpace(dir);
      if (space.free >= needed) {
        return true;
      }
    }

    return false;
  }
}
