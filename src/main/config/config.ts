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
const fs = require('fs/promises');
import { getEmbeddedServerPort } from '../common/embeddedServerPort';
import { join } from 'path';
import { machineId } from 'node-machine-id';
import { randomUUID } from 'crypto';
import os from 'os';

import { RegisterDisplay } from '../xmds/response/registerDisplay';
import { State } from '../common/state';
import { getPlayerDataDir, isSnap } from '../common/paths';

/**
 * HTTP proxy carried over from a legacy 1.8 player install, or configured locally.
 * `url` is the proxy origin (e.g. http://proxy.example.com:8080).
 */
export type ProxyConfig = {
  url: string;
  username?: string;
  password?: string;
};

/**
 * Read a persisted CMS address/key, treating anything that isn't a usable string as unset.
 *
 * These are only ever meant to hold strings, but a bad RegisterDisplay parse once wrote
 * xml2js attribute objects into config.json. A non-string here makes isConfigured() throw on
 * .trim() and strands the player on the splash screen, so discard it and let the normal
 * configuration flow take over.
 */
function readCmsField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** Reads an integer display profile setting, treating a missing or non-numeric value as unset. */
function toOptionalInt(value: unknown): number | null {
  if (value === null || value === undefined || String(value).trim() === '') {
    return null;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

// Every settings file is also written to a copy with this suffix, used if the file itself is damaged.
const BACKUP_SUFFIX = '.bak';

/**
 * Reads one of the player's JSON settings files.
 *
 * Returns null only when neither the file nor its backup exists, which is a fresh install.
 * A file that exists but can't be read is retried, since it may only be locked for a moment
 * (antivirus at boot, for example), and then its backup is used. If neither can be read the
 * error is thrown, so the caller never saves over a file that may still be fine.
 */
async function readSettings(path: string): Promise<any | null> {
  let error: unknown = null;

  for (const file of [path, path + BACKUP_SUFFIX]) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const data = JSON.parse(await fs.readFile(file, 'utf8'));

        if (file !== path) {
          console.error(`[Config] ${path} could not be read, using its backup`, {
            error: error instanceof Error ? error.message : String(error),
          });
        }

        return data;
      } catch (err: any) {
        if (err?.code === 'ENOENT') {
          break;
        }

        error ??= err;

        // Retrying cannot fix a damaged file.
        if (err instanceof SyntaxError) {
          break;
        }

        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }

  if (error) {
    throw error;
  }

  return null;
}

/**
 * Writes one of the player's JSON settings files, and then its backup.
 *
 * Each is written to a temporary file, flushed to disk and renamed into place, so a power
 * cut leaves at least one complete copy.
 */
async function writeSettings(path: string, content: string): Promise<void> {
  for (const file of [path, path + BACKUP_SUFFIX]) {
    const tmp = file + '.tmp';
    const handle = await fs.open(tmp, 'w');

    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }

    await fs.rename(tmp, file);
  }
}

/**
 * Reads a settings file at startup.
 *
 * Returns null when the player should start with new settings and save them: a fresh install,
 * or a file damaged beyond repair (kept beside it for diagnosis). Returns undefined when the
 * file can't be read at all; the player then runs on defaults without saving over it.
 */
async function loadSettings(path: string): Promise<any | null | undefined> {
  try {
    return await readSettings(path);
  } catch (error) {
    if (error instanceof SyntaxError) {
      const aside = `${path}.corrupt-${Date.now()}`;
      console.error(`[Config] ${path} and its backup are damaged, starting with new settings. The damaged file is kept as ${aside}`, {
        error: error.message,
      });
      await fs.rename(path, aside).catch(() => {});
      return null;
    }

    console.error(`[Config] ${path} could not be read, running without it`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

export class Config {
  // Environment
  readonly platform: string;
  readonly appType: string = 'electron';

  // App information
  readonly version: string = __APP_VERSION__;
  readonly versionCode: number = __APP_VERSION_CODE__;

  // Config file
  readonly savePath: string;
  readonly cmsSavePath: string;
  readonly dbPath: string;

  // Write queues — serialize concurrent writes per file
  private _saveQueue: Promise<void> = Promise.resolve();
  private _saveCmsQueue: Promise<void> = Promise.resolve();

  // State
  state: State;

  // Main configuration
  hardwareKey: string | undefined;
  xmrChannel: string | undefined;
  cmsUrl: string | undefined;
  cmsKey: string | undefined;
  library: string;

  // Settings from the CMS
  xmdsVersion: number | undefined;
  displayName: string | undefined;
  settings: any;
  displayTags: Record<string, string> = {};

  // Device info
  macAddress: string = '';

  // Set while a CMS transfer (changeCms) is in progress or has not yet been
  // confirmed successful, so it can be resumed on the next boot after a crash.
  pendingCmsTransfer: { cmsUrl: string; cmsKey: string; requestedAt: string } | null = null;

  // Upstream HTTP proxy, if the device needs one to reach the CMS.
  proxy: ProxyConfig | null = null;

  constructor(app: Electron.App, platform: string, state: State) {
    const savePath = app.getPath('userData');
    this.savePath = join(savePath, 'config.json');
    this.cmsSavePath = join(savePath, 'cms_config.json');
    this.platform = platform;

    // Bulk data (library + file store) lives outside the versioned snap data directory so
    // snap refreshes don't duplicate it. See getPlayerDataDir().
    const dataDir = getPlayerDataDir(savePath);
    this.library = isSnap() ? join(dataDir, 'xibo_library') : join(app.getPath('documents'), 'xibo_library');
    this.dbPath = join(dataDir, 'playerDb.db');
    this.settings = {};
    this.state = state;
    this.state.appVersionCode = this.versionCode;
  };

  async load() {
    console.log(`Loading ${this.savePath}`);

    console.alert(`Player version is ${this.versionCode}`, {
      shouldParse: false,
      eventType: 'Other',
      alertType: 'both',
    });

    console.alert(`Starting ${this.appType} application`, {
      shouldParse: false,
      eventType: 'App Start',
      alertType: 'both',
    });

    const data = await loadSettings(this.savePath);

    if (data) {
      this.hardwareKey = data.hardwareKey ?? (await machineId()).substring(0, 40);
      this.cmsUrl = readCmsField(data.cmsUrl);
      this.cmsKey = readCmsField(data.cmsKey);
      this.xmrChannel = data.xmrChannel ?? randomUUID();
      this.macAddress = data.macAddress || this.getMacAddress();
      this.pendingCmsTransfer = data.pendingCmsTransfer ?? null;
      this.proxy = data.proxy ?? null;
    } else {
      this.hardwareKey = (await machineId()).substring(0, 40);
      this.xmrChannel = randomUUID();
      this.macAddress = this.getMacAddress();

      // Only for a fresh install or a damaged file. An unreadable one is left alone.
      if (data === null) {
        await this.save();
      }
    }

    console.log(`Loading ${this.cmsSavePath}`);

    const cmsData = await loadSettings(this.cmsSavePath);

    if (cmsData) {
      this.displayName = cmsData.displayName;
      this.xmdsVersion = cmsData.xmdsVersion;
      this.settings = cmsData.settings || {};

      // Restore the last known approval status so offline boots can still attempt collection.
      // Default 2 means not registered, which correctly blocks collection on a fresh install.
      this.state.displayStatus = cmsData.displayStatus ?? 2;
    } else {
      this.displayName = this.getDefaultDisplayName();

      if (cmsData === null) {
        await this.saveCms();
      }
    }
  };

  async save() {
    this._saveQueue = this._saveQueue
      .then(() => this._doSave())
      .catch((err) => console.error(`[Config::save] Failed to save config:`, err));
    return this._saveQueue;
  };

  private async _doSave() {
    console.log(`Saving ${this.savePath}`);
    await writeSettings(
      this.savePath,
      JSON.stringify({
        hardwareKey: this.hardwareKey,
        xmrChannel: this.xmrChannel,
        cmsUrl: this.cmsUrl,
        cmsKey: this.cmsKey,
        macAddress: this.macAddress,
        platform: this.platform,
        pendingCmsTransfer: this.pendingCmsTransfer,
        proxy: this.proxy,
      }, null, 2),
    );
  };

  async saveCms() {
    this._saveCmsQueue = this._saveCmsQueue
      .then(() => this._doSaveCms())
      .catch((err) => console.error(`[Config::saveCms] Failed to save CMS config:`, err));
    return this._saveCmsQueue;
  };

  private async _doSaveCms() {
    console.log(`Saving ${this.cmsSavePath}`);
    await writeSettings(
      this.cmsSavePath,
      JSON.stringify({
        displayName: this.displayName,
        xmdsVersion: this.xmdsVersion,
        settings: this.settings,
        displayStatus: this.state.displayStatus,
      }, null, 2),
    );
  };

  isConfigured() {
    return readCmsField(this.cmsUrl) !== undefined && readCmsField(this.cmsKey) !== undefined;
  }

  isLicensed() {
    return true;
    // return this.licence.licensed;
  }

  /**
   * Points the player at a CMS, dropping the cached XMDS schema version whenever the
   * address changes so getSchemaVersion() fetches it again from the new one.
   */
  setCms(cmsUrl: string | undefined, cmsKey: string | undefined) {
    if (cmsUrl !== this.cmsUrl) {
      this.xmdsVersion = undefined;
    }

    this.cmsUrl = cmsUrl;
    this.cmsKey = cmsKey;
  }

  async setPendingCmsTransfer(pending: { cmsUrl: string; cmsKey: string; requestedAt: string }) {
    this.pendingCmsTransfer = pending;
    await this.save();
  }

  async clearPendingCmsTransfer() {
    this.pendingCmsTransfer = null;
    await this.save();
  }

  async setConfig(registerDisplay: RegisterDisplay) {
    console.log(`Set config from register display`);
    this.settings['licenceCode'] = registerDisplay.getSetting('licenceCode', null);
    this.settings['collectionInterval'] = registerDisplay.getSetting('collectInterval', 300);
    this.settings['xmrWebSocketAddress'] = registerDisplay.getSetting('xmrWebSocketAddress', null);
    this.settings['xmrCmsKey'] = registerDisplay.getSetting('xmrCmsKey', null);
    this.settings['isSspEnabled'] = registerDisplay.getSetting('isAdspaceEnabled', 0) === '1';
    this.settings['logLevel'] = registerDisplay.getSetting('logLevel', 'error');
    this.settings['aggregationLevel'] = registerDisplay.getSetting('aggregationLevel', 'Individual');
    this.settings['statsEnabled'] = registerDisplay.getSetting('statsEnabled', false) === '1';
    this.settings['offsetX'] = registerDisplay.getSetting('offsetX', 0);
    this.settings['offsetY'] = registerDisplay.getSetting('offsetY', 0);
    this.settings['sizeX'] = registerDisplay.getSetting('sizeX', 0);
    this.settings['sizeY'] = registerDisplay.getSetting('sizeY', 0);
    this.settings['sendCurrentLayoutAsStatusUpdate'] = registerDisplay.getSetting('sendCurrentLayoutAsStatusUpdate', false);
    // Off unless the CMS turns it on, as expected on a signage screen: the cursor then only
    // shows while the mouse is being moved (see updateCursor in renderer.ts).
    this.settings['enableMouse'] = registerDisplay.getSetting('enableMouse', '0') === '1';
    // Unset on the windows and linux profile types today, in which case the renderer keeps
    // its own default: Timed, for a few seconds.
    this.settings['actionBarMode'] = toOptionalInt(registerDisplay.getSetting('actionBarMode', null));
    this.settings['actionBarDisplayDuration'] = toOptionalInt(
      registerDisplay.getSetting('actionBarDisplayDuration', null),
    );
    this.settings['screenShotSize'] = Number(registerDisplay.getSetting('screenShotSize', 0)) || 0;
    this.settings['maxConcurrentDownloads'] = Math.max(
      1,
      Number(registerDisplay.getSetting('maxConcurrentDownloads', 2)) || 2,
    );
    this.displayTags = registerDisplay.getTags();
    // Port of the embedded web server. Applied at the next start of the player, see
    // common/embeddedServerPort.ts. Only replaced when the CMS sends a value: a display that
    // is not authorised gets a RegisterDisplay without settings, and dropping the saved port
    // then would move the player back to 9696, onto another player's port.
    const embeddedServerPort = registerDisplay.getSetting('embeddedServerPort', null);
    if (embeddedServerPort !== null) {
      this.settings['embeddedServerPort'] = embeddedServerPort;
    }
    this.settings['isRecordGeoLocationOnProofOfPlay'] = registerDisplay.getSetting('isRecordGeoLocationOnProofOfPlay', false) === '1';
    this.state.displayStatus = registerDisplay.status || 0;
    this.state.registrationCode = registerDisplay.code ?? '';
    this.state.registrationMessage = registerDisplay.message ?? '';

    // The CMS owns the display's name once it is registered; keep the local one if none is sent
    const cmsDisplayName = registerDisplay.getSetting('displayName', null);
    if (typeof cmsDisplayName === 'string' && cmsDisplayName.trim() !== '') {
      this.displayName = cmsDisplayName;
    }

    await this.saveCms();
  }

  getSetting(setting: string, defaultValue?: any) {
    if (setting == 'library') {
      return this.library;
    }
    if (this.settings && this.settings[setting]) {
      return this.settings[setting];
    } else {
      return defaultValue || null;
    }
  }

  getXmdsPlayerType(): string {
    // Reuses the CMS's existing 'windows'/'linux' display-profile types rather than
    // registering new 'electron-*' ones. The CMS has no 'electron-win'/'electron-linux'
    // profile type today, and sending one would fall back
    // to an empty "unknown" profile and drop the commercial-licence exemption. 'windows'
    // makes the CMS PascalCase every RegisterDisplay setting name, which
    // RegisterDisplay::resolveSettingKey() (src/main/xmds/response/registerDisplay.ts)
    // tolerates.
    return this.platform === 'win32' ? 'windows' : 'linux';
  }

  /** Names a new display after the machine, so it is easy to find in the CMS. */
  getDefaultDisplayName(): string {
    try {
      const hostname = os.hostname().trim();
      if (hostname) {
        return hostname;
      }
    } catch {
      // Fall through to the generic name.
    }

    return this.platform + ' Unknown player';
  }

  getMacAddress(): string {
    const interfaces = os.networkInterfaces();
    for (const name in interfaces) {
      const networkInterface = interfaces[name];
      if (networkInterface === undefined) continue;

      for (const details of networkInterface) {
        // Skip internal (loopback) and virtual addresses
        if (details.mac && details.mac !== '00:00:00:00:00:00' && !details.internal) {
          return details.mac;
        }
      }
    }

    return 'n/a';
  }

  toJson(): string {
    return JSON.stringify({
      platform: this.platform,
      appType: this.appType,
      version: this.version,
      versionCode: this.versionCode,
      savePath: this.savePath,
      cmsSavePath: this.cmsSavePath,
      dbPath: this.dbPath,
      hardwareKey: this.hardwareKey,
      xmrChannel: this.xmrChannel,
      cmsUrl: this.cmsUrl,
      cmsKey: this.cmsKey,
      library: this.library,
      xmdsVersion: this.xmdsVersion,
      displayName: this.displayName,
      settings: this.settings,
      isConfigured: this.isConfigured(),
      displayTags: this.displayTags,
      state: this.state.toJson(),
      pendingCmsTransfer: this.pendingCmsTransfer,
      proxy: this.proxy,
      embeddedServerPort: getEmbeddedServerPort(),
    });
  }
}
