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
 * SSP prefetch (the xiboPrefetch VAST extension).
 *
 * An SSP can list the creatives it is about to run at a prefetch URL, which AXE passes on in a
 * wrapped ad. As in the Windows player (ExchangeManager.cs), each URL is held in memory, called
 * when it is first received and then every 24 hours, however many ads carry it. The creatives it
 * lists are downloaded ahead of play.
 *
 * The URL is one of:
 * - `<url>`: the response is an array of creative URLs
 * - `<url>||<url property>||<CreativeId property>||<MIME type property>`: the response is an array
 *   of objects. The CreativeId and MIME type properties are optional. As in the Windows player, a
 *   video's MIME type gives its file an extension, so it is saved under the name the ad looks for.
 */

// Called again this long after it was last called.
export const PREFETCH_INTERVAL_MS = 24 * 60 * 60 * 1000;

// The most prefetch URLs held at once. Past this the first one added is dropped, so a URL with a
// cache-buster cannot grow the list forever.
export const MAX_PREFETCH_URLS = 20;

// The most creatives taken from one response.
export const MAX_PREFETCH_CREATIVES = 100;

export type PrefetchSpec = {
  url: string;
  urlProp: string | null;
  idProp: string | null;
  mimeProp: string | null;
};

export type PrefetchCreative = {
  url: string;
  creativeId: string | null;
  mimeType: string | null;
};

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Splits a prefetch extension into the URL to call and the properties to read.
 *
 * @return null if it is not usable
 */
export function parsePrefetchSpec(raw: string): PrefetchSpec | null {
  const parts = (raw ?? '').trim().split('||').map(part => part.trim());

  if (!isHttpUrl(parts[0])) {
    return null;
  }

  if (parts.length === 1) {
    return { url: parts[0], urlProp: null, idProp: null, mimeProp: null };
  }

  // With || the response is a list of objects, and we must know where the URL is.
  if (!parts[1]) {
    return null;
  }

  return {
    url: parts[0],
    urlProp: parts[1],
    idProp: parts[2] || null,
    mimeProp: parts[3] || null,
  };
}

/**
 * Reads the creatives from a prefetch response. Anything unusable is skipped and logged:
 * a body that is not JSON or not an array gives no creatives, and an entry of the wrong shape is
 * left out. Repeated URLs are taken once, and no more than MAX_PREFETCH_CREATIVES are taken.
 */
export function parsePrefetchResponse(body: unknown, spec: PrefetchSpec): PrefetchCreative[] {
  let data = body;
  if (typeof body === 'string') {
    try {
      data = JSON.parse(body);
    } catch {
      console.error('[SspPrefetch] Response is not JSON', { url: spec.url });
      return [];
    }
  }

  if (!Array.isArray(data)) {
    console.error('[SspPrefetch] Response is not an array', { url: spec.url });
    return [];
  }

  if (data.length > MAX_PREFETCH_CREATIVES) {
    console.warn('[SspPrefetch] Response lists ' + data.length + ' creatives, taking the first '
      + MAX_PREFETCH_CREATIVES, { url: spec.url });
  }

  const creatives: PrefetchCreative[] = [];
  const seen = new Set<string>();
  let skipped = 0;

  for (const entry of data) {
    if (creatives.length >= MAX_PREFETCH_CREATIVES) {
      break;
    }

    let creative: PrefetchCreative | null = null;

    if (spec.urlProp === null) {
      if (isHttpUrl(entry)) {
        creative = { url: entry.trim(), creativeId: null, mimeType: null };
      }
    } else if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      const url = record[spec.urlProp];

      if (isHttpUrl(url)) {
        const id = spec.idProp ? record[spec.idProp] : null;
        const mimeType = spec.mimeProp ? record[spec.mimeProp] : null;
        creative = {
          url: url.trim(),
          creativeId: (typeof id === 'string' || typeof id === 'number') && String(id).trim() !== ''
            ? String(id).trim()
            : null,
          mimeType: typeof mimeType === 'string' && mimeType.trim() !== '' ? mimeType.trim() : null,
        };
      }
    }

    if (creative === null) {
      skipped++;
      continue;
    }

    const key = creative.url + '|' + (creative.creativeId ?? '');
    if (!seen.has(key)) {
      seen.add(key);
      creatives.push(creative);
    }
  }

  if (skipped > 0) {
    console.warn('[SspPrefetch] Skipped ' + skipped + ' unusable entries', { url: spec.url });
  }

  return creatives;
}

type PrefetchEntry = {
  spec: PrefetchSpec;
  fileScheme: string;
  lastCalled: number;
};

// Calls a prefetch URL and returns its body.
export type PrefetchFetcher = (url: string) => Promise<unknown>;

// Receives the creatives a prefetch URL listed, and the file scheme of the ad that carried it.
export type PrefetchHandler = (creatives: PrefetchCreative[], fileScheme: string) => void;

export class SspPrefetch {
  private readonly fetcher: PrefetchFetcher;
  private readonly onCreatives: PrefetchHandler;
  private readonly now: () => number;
  private readonly entries = new Map<string, PrefetchEntry>();

  constructor(fetcher: PrefetchFetcher, onCreatives: PrefetchHandler, now: () => number = Date.now) {
    this.fetcher = fetcher;
    this.onCreatives = onCreatives;
    this.now = now;
  }

  get urls(): string[] {
    return Array.from(this.entries.keys());
  }

  /**
   * A wrapped ad carried this prefetch URL. A new URL is called straight away; one already held
   * is not, so it is called once every 24 hours and not once per ad.
   */
  add(raw: string, fileScheme: string = 'creativeId') {
    const key = (raw ?? '').trim();
    const existing = this.entries.get(key);

    if (existing) {
      existing.fileScheme = fileScheme;
      return;
    }

    const spec = parsePrefetchSpec(key);
    if (spec === null) {
      console.error('[SspPrefetch] Ignoring unusable prefetch URL: ' + key);
      return;
    }

    if (this.entries.size >= MAX_PREFETCH_URLS) {
      // A Map keeps the order entries were added in, so the first key is the oldest.
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
      console.info('[SspPrefetch] Too many prefetch URLs, dropped ' + oldest);
    }

    const entry: PrefetchEntry = { spec, fileScheme, lastCalled: this.now() };
    this.entries.set(key, entry);
    console.info('[SspPrefetch] New prefetch URL: ' + key, { count: this.entries.size });

    void this.call(entry);
  }

  /**
   * Run regularly (every hour). Calls each URL last called 24 hours or more ago. Times are
   * wall-clock, so after a sleep each due URL is called once, not once for every day missed.
   */
  tick() {
    const now = this.now();

    for (const entry of this.entries.values()) {
      if (now - entry.lastCalled >= PREFETCH_INTERVAL_MS) {
        entry.lastCalled = now;
        void this.call(entry);
      }
    }
  }

  clear() {
    this.entries.clear();
  }

  private async call(entry: PrefetchEntry) {
    console.debug('[SspPrefetch] Calling ' + entry.spec.url);

    let body: unknown;
    try {
      body = await this.fetcher(entry.spec.url);
    } catch (e) {
      console.error('[SspPrefetch] Prefetch call failed: ' + (e as Error).message, { url: entry.spec.url });
      return;
    }

    const creatives = parsePrefetchResponse(body, entry.spec);
    console.info('[SspPrefetch] ' + creatives.length + ' creatives listed', { url: entry.spec.url });

    if (creatives.length > 0) {
      this.onCreatives(creatives, entry.fileScheme);
    }
  }
}
