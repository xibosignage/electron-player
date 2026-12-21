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
const { readFileSync } = require('fs');
import { createHash } from 'crypto';
import { installExtension, JQUERY_DEBUGGER } from 'electron-devtools-installer';
import {
  app, WebContentsView, BrowserWindow, ipcMain, session, screen, powerSaveBlocker, webFrameMain,
} from 'electron';
import { join } from 'path';
import { optimizer, is, electronApp } from '@electron-toolkit/utils';
import { Xmr } from '@xibosignage/xibo-communication-framework';
import axios from 'axios';
import 'dotenv/config';
import { DateTime } from 'luxon';
import os from 'os';
import { IXlrEvents } from '@xibosignage/xibo-layout-renderer';
import { monitorEventLoopDelay } from 'perf_hooks';

import icon from '../../resources/icon.png?asset';
import { Config } from './config/config';
import { Xmds, validateAndRegister } from './xmds/xmds';
import { State } from './common/state';
import { createFileServer, port as fileServerPort } from './express';
import {
  downloadFile,
  downloadResourceFile,
  getDownloadedFiles,
  getLayoutFile,
  FileManagerFileType,
  downloadWidgetDataFile,
  getWidgetFile,
  purge,
  purgeAll,
  isPurging,
  setIsPurging,
  findLayoutFileByCode,
  getFileByName,
  isResourceUpToDate,
  resourceFileName,
  saveRequiredFilesList,
  requiredFileName,
  isDownloadedStatus,
  isFileDownloaded,
  isWidgetDataFresh,
  markFileFailed,
} from './common/fileManager';
import { runWithConcurrency } from './common/concurrency';
import { setRequiredFilesDownloading } from './common/sspCreatives';
import RequiredFiles from './xmds/response/requiredFiles';
import Schedule from './xmds/response/schedule/schedule';
import ScheduleManager from './common/scheduleManager';
import { migrateLegacyPlayer } from './migration/legacyPlayer';
import { applyProxyConfig } from './common/proxy';
import { ensureAutostartEntry, installCrashRecovery } from './common/watchdog';
import { InputLayoutType, LocalFile, RequiredFile } from './common/types';
import { ConsoleDB } from '../shared/console/ConsoleDB';
import { createExtendedConsole, registerConfigAdapter } from '../shared/console/ExtendedConsole';
import { PoPStats } from './common/stats/PoPStats';
import { getWidgetDataKey, submitStatXmlString } from './common/parser';
import { Layout } from './xmds/response/schedule/events/layout';
import { ConfigData, MainCallbackType, DataConnectorPayload } from '../shared/types';
import { realtimeDataStore } from './dataConnector/realtimeDataStore';
import { commandManager, setMacroContext } from '../shared/command/commandManager';
import { registerLocalCommands } from './command/localCommands';
import { scheduleCriteriaManager } from '../shared/scheduleCriteria/scheduleCriteriaManager';
import { geoLocationManager } from './common/geoLocationManager';
import { xmdsMakeScreenshot } from '../shared/utils/xmdsUtil';
import { ensureScreenshotDir, FaultChannel } from '../shared/utils/screenshotDirectory';
import { isWayland } from '../shared/utils/displayEnvironment';
import { DefaultLayout } from './xmds/response/schedule/events/defaultLayout';
import { OverlayLayout } from './xmds/response/schedule/events/overlayLayout';
import { Faults, FaultCodes } from '../shared/faults/Faults';
import Ssp from './common/ssp';
import SspLayout from './xmds/response/schedule/events/sspLayout';
import { isValidCmsTarget, performCmsTransfer } from './cms/transferCms';
import { configureMouse, setActionBar, setMouseEnabled } from './common/mouse';

// Only one player may run at a time. A second copy (for example when both the Startup shortcut
// and the autostart entry start one at login) would fight this one over port 9696, the
// databases and XMR, so it exits and this one is brought to the front instead.
if (!app.requestSingleInstanceLock()) {
  console.log('[MAIN] The player is already running, exiting');
  app.exit(0);
}

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
  }
});

/**
 * Extract the layout `code` attribute from an XLF file without fully parsing it.
 * Returns undefined if the file cannot be read or does not contain a code attribute.
 * Used to pre-populate InputLayoutType.code so navLayout can match by code without
 * fetching and parsing every XLF at runtime.
 */
function extractLayoutCode(localPath: string): string | undefined {
  try {
    const content: string = readFileSync(localPath, 'utf-8');
    const match = content.match(/\bcode="([^"]*)"/);
    return match?.[1] || undefined;
  } catch {
    return undefined;
  }
}

// Passive event-loop lag monitor — logs a warning whenever the main thread is
// blocked for more than 50 ms. Helps verify that sync-I/O fixes are working.
const elMonitor = monitorEventLoopDelay({ resolution: 10 });
elMonitor.enable();
setInterval(() => {
  const maxMs = elMonitor.max / 1e6;
  if (maxMs > 50) {
    console.warn(`[EL-LAG] Main process blocked for ${maxMs.toFixed(0)} ms in the last 10 s`);
  }
  elMonitor.reset();
}, 10_000);

// [DIAG] Temporary data-connector load instrumentation. Remove after diagnosis.
// Uses console._log (raw — no IPC, no DB) so the probe itself adds no load.
const __dcDiag = { setN: 0, setBytes: 0, getN: 0, getBytes: 0, md5N: 0, md5MaxMs: 0, md5Bytes: 0 };
(globalThis as any).__dcDiag = __dcDiag;
setInterval(() => {
  (console as any)._log(
    `[DIAG main] realtime-set=${__dcDiag.setN}/10s setBytes=${__dcDiag.setBytes}`
    + ` realtime-get=${__dcDiag.getN} getBytes=${__dcDiag.getBytes}`
    + ` md5reads=${__dcDiag.md5N} md5MaxMs=${__dcDiag.md5MaxMs.toFixed(1)} md5Bytes=${__dcDiag.md5Bytes}`,
  );
  __dcDiag.setN = 0; __dcDiag.setBytes = 0; __dcDiag.getN = 0; __dcDiag.getBytes = 0;
  __dcDiag.md5N = 0; __dcDiag.md5MaxMs = 0; __dcDiag.md5Bytes = 0;
}, 10_000);

// Axios interceptors
axios.interceptors.request.use(req => {
  console.log('[HTTP →]', { method: req.method, url: req.url });
  return req;
});

axios.interceptors.response.use(
  res => {
    console.log('[HTTP ←]', { status: res.status, url: res.config.url });
    return res;
  },
  err => {
    // Log only metadata — never the response body, which can be large XML.
    console.error('[HTTP ✖]', {
      message: err.message,
      code: err.code,
      url: err.config?.url,
      status: err.response?.status,
    });
    return Promise.reject(err);
  }
);

const popStats = new PoPStats();
const db = new ConsoleDB();
const consoleMain = createExtendedConsole({
  db,
  context: 'main',
  getLogLevel: () => config.getSetting('logLevel', 'error'),
});
const faults = new Faults(db);

// The screenshot code lives in shared/ and cannot import this Faults instance without a
// circular import, so it is handed this channel to raise and clear faults through.
const faultChannel: FaultChannel = {
  report: (code: FaultCodes, reason: string, expires?: string) =>
    faults.emitter.emit('message', { code, reason, expires }),
  clear: (code: FaultCodes) => faults.clearByCode(code),
};

// Replace global console in main
(globalThis as any).console = consoleMain;

// Without a listener, an uncaught error shows Electron's error dialog on top of the signage until
// someone closes it, and a rejected promise is only printed to stdout. Log both instead, so they
// reach the CMS, and keep playing.
process.on('uncaughtException', (error) => {
  console.error('[MAIN] Uncaught exception', {
    message: error?.message,
    stack: error?.stack,
  });
  // A failure here would end up back in this handler, so it is only logged.
  try {
    faults.emitter.emit('message', {
      code: FaultCodes.FaultGeneralError,
      reason: 'Uncaught exception: ' + (error?.message ?? String(error)),
    });
  } catch (faultError) {
    console.error('[MAIN] Could not raise a fault for the uncaught exception', { faultError });
  }
});

process.on('unhandledRejection', (reason) => {
  console.error('[MAIN] Unhandled promise rejection', {
    message: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
});

// Receive logs from renderer
ipcMain.handle('renderer-log', (_event, level: string, args: any) => {
  const fn = (consoleMain as any)[level] ?? consoleMain.log;
  fn('[RENDERER]', args);
});

let appConfig: ConfigData;
let statusWindowVisible = false;
const state = new State();
export const config = new Config(app, process.platform, state);
registerConfigAdapter({ getConfig: () => JSON.parse(config.toJson()) });
state.width = 1280;
state.height = 720;

// Populate LAN IP from the device's network interfaces
const lanIp = Object.values(os.networkInterfaces())
  .flat()
  .find(iface => iface?.family === 'IPv4' && !iface.internal);
state.lanIpAddress = lanIp?.address ?? '';

// Keep state in sync whenever the geolocation manager accepts a new location
geoLocationManager.on('geoLocationUpdated', () => {
  const { latitude, longitude } = geoLocationManager.getCurrentLocation();
  console.debug('[MAIN] geoLocationUpdated event received', {
    latitude,
    longitude,
  });
  if (latitude !== null) state.latitude = latitude;
  if (longitude !== null) state.longitude = longitude;
});

let xmds: Xmds;
let xmr: Xmr;
let schedule: Schedule;
let manager: ScheduleManager;
let ssp: Ssp;
let pendingScheduleRefresh = false;

/**
 * Builds the list of layouts XLR resolves the playback loop against.
 */
// Scheduled layout duration in seconds, so XLR can time loading the next layout's
// widgets shortly before this one ends. Undefined when the schedule gives none.
const layoutDuration = (item: object): number | undefined => {
  const duration = 'duration' in item ? Number((item as { duration: unknown }).duration) : NaN;
  return Number.isFinite(duration) && duration > 0 ? duration : undefined;
};

const buildScheduleLayouts = (currentSchedule: Schedule): InputLayoutType[] =>
  [...currentSchedule.layouts, currentSchedule.defaultLayout, ...currentSchedule.overlays]
    .reduce((arr: InputLayoutType[], item: Layout | DefaultLayout | OverlayLayout | SspLayout) => {
      // SSP layout: no file on disk, send a placeholder so XLR can fire adRequest
      if (item instanceof SspLayout) {
        const sspLayoutItem = item as SspLayout;

        return [...arr, sspLayoutItem];
      }

      const _layout = getLayoutFile(item.file) as LocalFile;

      let _collection = [...arr];

      if (_layout) {
        const layoutItem: InputLayoutType = {
          layoutId: item.file,
          response: item.response,
          path: _layout.name,
          shortPath: _layout.name,
          scheduleId: 'scheduleId' in item ? (item as Layout).scheduleId : -1,
          shareOfVoice: 'shareOfVoice' in item ? (item as (Layout | OverlayLayout | SspLayout)).shareOfVoice : 0,
          code: _layout.localPath ? extractLayoutCode(_layout.localPath) : undefined,
          duration: layoutDuration(item),
        };

        if (item instanceof OverlayLayout || 'isOverlay' in item) {
          layoutItem.isOverlay = item.isOverlay as boolean;
        }

        _collection = [
          ...arr,
          layoutItem,
        ];
      }

      return _collection;
    }, []);

// Memoized so the work below only ever runs once per process, no matter how many callers
// invoke loadConfig(). It's called from two independent places — main's own boot (init())
// and the renderer's boot script, via the 'load-config' IPC handler below — with no
// coordination between them. Without this cache, both could run concurrently: migration
// and config.load() would race each other's file reads/writes, and Config.load()'s "no
// config.json yet, generate a fresh identity" fallback could fire in one call after the
// other has already migrated the real identity into memory but before it's hit disk,
// silently clobbering the migrated hardwareKey for that boot's first RegisterDisplay.
let loadConfigPromise: Promise<any> | null = null;

const loadConfig = async () => {
  if (loadConfigPromise) {
    return loadConfigPromise;
  }

  loadConfigPromise = (async () => {
    console._log('[MAIN] > Loading config started');
    const t = Date.now();

    // Import identity from a legacy player, if this is a first boot after an in-place
    // upgrade. Must run before config.load(), which would otherwise generate and persist
    // a fresh hardware key and permanently orphan the display in the CMS.
    await migrateLegacyPlayer(config);

    await config.load();

    // Must happen before the first XMDS collection: devices migrated from a legacy player
    // may only be able to reach their CMS through an upstream proxy. Lives here (rather
    // than only in main's own boot sequence) so it's guaranteed to complete before
    // whichever caller gets here first sees isConfigured() and proceeds to trigger XMDS.
    await applyProxyConfig(config.proxy);

    console._log(`[MAIN] > Loading config finished in ${Date.now() - t}ms`);

    appConfig = JSON.parse(config.toJson());

    if (appConfig && typeof appConfig.state === 'string') {
      appConfig.state = JSON.parse(appConfig.state);
    }

    return appConfig;
  })();

  return loadConfigPromise;
};

// Register load config handler
ipcMain.handle('load-config', async (_event) => await loadConfig());

ipcMain.handle('get-config', async (_event) => appConfig);

// Bind to some events from the renderer for configuration.
ipcMain.handle('xmds-try-register', async (_event, _config) => {
  console.log('xmds-try-register: ', { _config });
  const configData = _config as ConfigData;
  config.setCms(configData.cmsUrl, configData.cmsKey);
  config.displayName = configData.displayName;

  return await validateAndRegister(new Xmds(config));
});

ipcMain.handle('ssp-get-ad', async () => {
  console.debug('[MAIN][ssp-get-ad] SSP ad requested from renderer', {
    ssp,
  });
  if (!ssp) return null;
  const sspAd = await ssp.getAd();
  console._log('[MAIN][ssp-get-ad] SSP ad generated', { sspAd });
  if (!sspAd) return null;
  return sspAd;
});

ipcMain.handle('ssp-report-impression', async (_event, { urls, duration, lat, lng }: { urls: string[], duration: number, lat: number | null, lng: number | null }) => {
  console.debug('[MAIN][ssp-report-impression] Reporting SSP impression', { urls, duration, lat, lng });
  if (!ssp) return;
  await ssp.reportImpression(urls, duration, DateTime.now(), lat, lng);
});

ipcMain.handle('ssp-report-error', async (_event, { urls, code }: { urls: string[], code: number }) => {
  console.debug('[MAIN][ssp-report-error] Reporting SSP error', { urls, code });
  if (!ssp) return;
  await ssp.reportError(urls, code);
});

ipcMain.handle('ssp-get-widget-ad', async (_event, partnerId: string) => {
  console.debug('[MAIN][ssp-get-widget-ad] SSP widget ad requested', { partnerId });
  if (!ssp) return null;
  return ssp.getWidgetAd(partnerId);
});

ipcMain.handle('ssp-report-widget-impression', async (_event, urls: string[], duration: number) => {
  console.debug('[MAIN][ssp-report-widget-impression] Reporting SSP widget impression', { urls, duration });
  if (!ssp) return;
  await ssp.reportWidgetImpression(urls, duration);
});

ipcMain.handle('find-layout-by-code', async (_event, code: string) => {
  return findLayoutFileByCode(code);
});

// ─── Data connector (renderer → main) ────────────────────────────────────────
// Connectors run in sandboxed iframes in the renderer; these handlers persist
// their output and criteria into the main process so the in-process Express
// /realtime endpoint can serve the data and so criteria can gate assessment.

/**
 * Store a realtime value written by a data connector. Returns a success/status
 * shape the renderer's connector bridge maps back to the connector's callbacks.
 */
ipcMain.handle('realtime-set', (_event, { dataKey, dataSetId, data }: { dataKey: string; dataSetId: number; data: string }) => {
  try {
    realtimeDataStore.set(dataKey, dataSetId, data);
    const __d = (globalThis as any).__dcDiag; if (__d) { __d.setN++; __d.setBytes += data?.length ?? 0; } // [DIAG]
    return { success: true, status: 200 };
  } catch (e) {
    console.error('[MAIN::realtime-set] > Failed to store realtime data', {
      dataKey,
      dataSetId,
      error: (e as Error)?.message ?? String(e),
    });
    return { success: false, status: 500 };
  }
});

/**
 * Drop all realtime data owned by a data connector (dataSet) when it stops.
 */
ipcMain.handle('realtime-clear', (_event, dataSetId: number) => {
  realtimeDataStore.deleteByDataSetId(dataSetId);
});

/**
 * Relay schedule criteria set by a data connector into the shared criteria
 * manager, then re-assess connectors so criteria-gated connectors react.
 */
ipcMain.handle('connector-criteria', (_event, { metric, value, ttl }: { metric: string; value: any; ttl?: number }) => {
  if (!metric || value === undefined || value === null) {
    return;
  }
  scheduleCriteriaManager.addOrReplace(metric, value, ttl);
  manager?.assessDataConnectors();
});

/**
 * Proxy an HTTP request from a data connector through the Node.js main process.
 * The renderer runs inside Chromium which enforces CORS; Node.js has no such
 * restriction, so third-party APIs that don't send CORS headers are reachable
 * from here but not from a renderer fetch().
 */
ipcMain.handle('connector-request', async (
  _event,
  { path, method = 'GET', headers = {}, data }: {
    path: string;
    method?: string;
    headers?: Record<string, string>;
    data?: string;
  },
) => {
  try {
    const res = await axios({
      url: path,
      method,
      headers,
      data,
      validateStatus: () => true,
      timeout: 30_000,
      responseType: 'text',
    });
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      body: typeof res.data === 'string' ? res.data : JSON.stringify(res.data),
    };
  } catch (e: any) {
    console.error('[MAIN::connector-request] > Request failed', {
      path,
      error: e?.message ?? String(e),
    });
    return { ok: false, status: 0, body: e?.message ?? String(e) };
  }
});

ipcMain.handle('execute-xlr-event', async (_event, { eventName, payload }: { eventName: keyof IXlrEvents, payload: any }) => {
  console.debug(`[MAIN] [execute-xlr-event] > Executing XLR event from renderer`, {
    eventName,
    payload
  });

  if (eventName === 'layoutStart') {
    state.currentLayoutId = payload.layoutId;

    if (Object.hasOwn(config.settings, 'sendCurrentLayoutAsStatusUpdate') &&
      config.settings.sendCurrentLayoutAsStatusUpdate === true
    ) {
      console.debug('[MAIN] [XLR::on("layoutStart")] > Sending current layout as status update to CMS', {
        layoutId: state.currentLayoutId,
      });

      await xmds.notifyStatus(['currentLayoutId']);
    }
  } else if (eventName === 'layoutEnd' || eventName === 'overlayEnd') {
    if (manager) {
      await manager.incrementPlayCount(payload.scheduleId);
      console.debug(`[MAIN] [execute-xlr-event] > Play count incremented`, {
        event: eventName,
        scheduleId: payload.scheduleId,
        playStats: manager.getPlayStats(payload.scheduleId),
      });
    }
  } else if (eventName === 'commandCodeReceived') {
    // Handle command code received event
    await commandManager.executeCommandByCode(payload.commandCode);
  } else if (eventName === 'commandStringReceived') {
    // Handle command string received event
    await commandManager.executeCommandByString(payload.commandString);
  }
});

// Collects all status-window data and pushes the rendered HTML to the renderer.
// Called both by the 5-second interval (while visible) and immediately when the
// window is first shown, so the window is never blank on open.
const collectAndPushStatus = async (win: BrowserWindow) => {
  // Read these from their sources on every refresh rather than copying them once at
  // startup: on a fresh install the CMS, display name and XMR state all change after boot.
  config.state.version = config.version ?? '';
  config.state.cmsUrl = config.cmsUrl ?? '';
  config.state.deviceName = config.displayName ?? '';
  config.state.xmrConnected = xmr ? xmr.isConnected : null;
  if (xmr?.lastMessageAt) {
    config.state.lastXmrMessage = xmr.lastMessageAt;
  }

  config.state.activeFaults = faults.getActiveFaults();
  config.state.pendingStatsCount = popStats.getCount();
  config.state.pendingLogsCount = db.count();
  config.state.globalDependenciesCount = manager?.globalDependenciesCount ?? 0;
  config.state.globalDependenciesReadyCount = manager?.globalDependenciesReadyCount ?? 0;
  config.state.missingGlobalDependencies = manager?.missingGlobalDependencies ?? [];

  const rawCriteria = scheduleCriteriaManager.getActiveCriteria();
  config.state.activeCriteria = Object.fromEntries(
    Object.entries(rawCriteria).map(([key, entry]) => [key, {
      metric: entry.metric,
      value: entry.value,
      ttl: entry.ttl,
    }])
  );

  config.state.recentLogs = db.getRecentLogs(5).map(l => ({
    level: l.level ?? '',
    message: l.message ?? '',
    timestamp: l.timestamp ?? 0,
  }));

  try {
    const diskStats = await fs.statfs(config.getSetting('library'));
    config.state.totalSpace = diskStats.bsize * diskStats.blocks;
    config.state.availableSpace = diskStats.bsize * diskStats.bavail;
  } catch (err) {
    console.warn('[MAIN] Could not read disk stats:', err);
  }

  win.webContents.send('state-change', config.state.toHtml());
};

const configureIpc = (win) => {
  ipcMain.on('open-child-window', (_event, url) => {
    const view = new WebContentsView({ webPreferences: { devTools: is.dev } });
    win.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 800, height: 600 });
    view.webContents.loadURL(url);
  });

  // renderer requests a callback
  ipcMain.handle('request-callback', () => {
    return {
      callbackName: 'run',
    }
  });

  // Re-send the current loop so a reloaded renderer resumes playback instead of sitting on the splash
  ipcMain.on('renderer-ready', () => {
    // The renderer is playing, so it doesn't need reloading.
    clearRendererStartCheck();

    // Nothing to restore until the first boot has built a schedule
    if (!manager) {
      return;
    }

    const layouts = manager.layouts;
    const splashScreenOnly = layouts.length === 1 && layouts[0].file === 0;

    // The renderer already comes up on the splash, so there is nothing to send
    if (layouts.length === 0 || splashScreenOnly) {
      return;
    }

    console.debug('[MAIN::renderer-ready] > Re-sending the current layout loop', {
      count: layouts.length,
    });

    // XLR resolves the loop against this list, so it has to arrive first
    if (schedule) {
      win.webContents.send('update-unique-layouts', buildScheduleLayouts(schedule));
    }

    manager.emitter.emit('layouts', layouts);
  });

  ipcMain.handle('invoke-callback', async (_event, { callbackName, args }) => {
    const fn = mainFunctions[callbackName];
    if (!fn) throw new Error(`No such main function: ${callbackName}`);
    return fn(...args);
  });

  ipcMain.on('stats-bc-message', (_event, payload) => {
    popStats.emitter.emit('message', payload);
    BrowserWindow.getAllWindows().forEach((win) => {
      win.webContents.send('stats-bc-message', payload);
    });
  });

  ipcMain.on('report-fault', (_event, faultData) => {
    console.debug('[MAIN] report-fault event received', faultData);
    faults.emitter.emit('message', faultData);
  });

  ipcMain.on('status-window-visibility', (_event, visible: boolean) => {
    statusWindowVisible = visible;
    if (visible) {
      // Push immediately so the window isn't blank while waiting for the first interval tick.
      collectAndPushStatus(win);
    }
  });
};

/**
 * Keys that open the status window from a remote control.
 *
 * Only remote keys belong here. The "i" shortcut stays in the renderer because
 * before-input-event cannot tell whether the user is typing into a text field, and "i"
 * would otherwise fire while a CMS address is being typed on the config screen.
 */
const STATUS_WINDOW_OPEN_KEYS = ['info', 'help'];

/**
 * Opens the status window when a remote's Info or Help key is pressed.
 *
 * Handled here rather than in the renderer because keydown events do not cross iframe
 * boundaries, and XLR plays every widget inside an iframe. Once focus is inside a playing
 * layout a renderer listener never sees the key, whereas before-input-event receives it
 * whichever frame has focus.
 */
const configureRemoteInput = (win: BrowserWindow) => {
  win.webContents.on('before-input-event', (_event, input) => {
    // Ignore auto-repeat so holding the key down doesn't spam the IPC channel.
    if (input.type !== 'keyDown' || input.isAutoRepeat) {
      return;
    }

    if (!STATUS_WINDOW_OPEN_KEYS.includes(input.key.toLowerCase())) {
      return;
    }

    if (!win.isVisible()) {
      return;
    }

    console.debug('[MAIN::configureRemoteInput] - Showing status window', { key: input.key });
    win.webContents.send('showStatusWindow');
  });
};

const configureExpress = () => {
  createFileServer(config, mainWindow, faults, handleTrigger);
};

const configureFileManager = () => {
  ipcMain.handle('download-file', async (_event, file: FileManagerFileType) => {
    await downloadFile(file);
    return getDownloadedFiles();
  });

  ipcMain.handle('get-files', async () => {
    return getDownloadedFiles();
  });
};

type WindowGeometry = { x: number, y: number, width: number, height: number };

// Read directly from config.settings rather than config.getSetting(), which turns a 0 into null.
const getWindowGeometry = (): WindowGeometry => ({
  x: Number(config.settings.offsetX) || 0,
  y: Number(config.settings.offsetY) || 0,
  width: Number(config.settings.sizeX) || 0,
  height: Number(config.settings.sizeY) || 0,
});

/**
 * Applies the display profile's offset/size settings to the window. A missing or zero size means
 * fullscreen, which is also what a new install gets before it has registered with the CMS.
 */
const applyWindowGeometry = (win: BrowserWindow) => {
  const geometry = getWindowGeometry();

  if (geometry.width <= 0 || geometry.height <= 0) {
    console.debug('[MAIN] applyWindowGeometry > No size settings, setting window to fullscreen', geometry);
    win.setFullScreen(true);
    const { width, height } = screen.getDisplayMatching(win.getBounds()).size;
    state.width = width;
    state.height = height;
    return;
  }

  console.debug('[MAIN] applyWindowGeometry > Setting window to custom dimensions and position', geometry);

  // Leaving fullscreen or maximized is asynchronous on Linux and macOS, and restores the bounds
  // the window had before, so wait for it to finish before applying ours. setBounds() does
  // nothing while the window is maximized.
  const setBounds = () => win.setBounds(geometry);
  if (win.isFullScreen()) {
    win.once('leave-full-screen', setBounds);
    win.setFullScreen(false);
  } else if (win.isMaximized()) {
    win.once('unmaximize', setBounds);
    win.unmaximize();
  } else {
    setBounds();
  }

  state.width = geometry.width;
  state.height = geometry.height;
};

/**
 * False when the player started with no display profile saved, i.e. a new install that has not
 * registered yet. That first session stays fullscreen; the CMS size is saved and used from the
 * next start.
 */
let hasSavedGeometry = false;

let mainWindow: BrowserWindow;

// How long a configured renderer has to start playing after it loads.
const RENDERER_START_TIMEOUT_MS = 60 * 1000;
let rendererStartTimer: NodeJS.Timeout | null = null;

/**
 * Gives an HTML widget the display's tags through xiboIC, once its frame has loaded. The player
 * page is file:// and widgets come from the local file server, so the layout renderer can't
 * reach into the widget frame; main can run script in any frame. Read in the widget with
 * xiboIC.get(xiboICTargetId, 'displayTags'). Frames without xiboIC are left alone.
 */
function setWidgetDisplayTags(isMainFrame: boolean, frameProcessId: number, frameRoutingId: number) {
  if (isMainFrame) {
    return;
  }

  try {
    const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
    if (!frame || !frame.url.startsWith(`http://localhost:${fileServerPort}/`)) {
      return;
    }

    // A copy, as JSON in a script (no HTML), so no value can break out of it.
    const tags = JSON.stringify(config.displayTags ?? {});
    frame.executeJavaScript(
      '(function(t){ if (window.xiboIC && typeof xiboICTargetId !== "undefined") '
      + 'xiboIC.set(xiboICTargetId, "displayTags", t); })(' + tags + ')',
    ).catch(() => {
      // The frame went away before the script ran.
    });
  } catch {
    // The frame went away.
  }
}

/**
 * Reloads the renderer if it doesn't start playing within RENDERER_START_TIMEOUT_MS, for
 * example when XLR fails or hangs while starting. renderer-ready cancels it. Nothing is set
 * up while the player isn't configured, since the configuration screen never sends it.
 */
function watchRendererStart(win: BrowserWindow) {
  clearRendererStartCheck();

  if (!config.isConfigured()) {
    return;
  }

  rendererStartTimer = setTimeout(() => {
    rendererStartTimer = null;
    console.error(`[MAIN] The renderer did not start playing within ${RENDERER_START_TIMEOUT_MS / 1000} seconds, reloading it`);

    if (!win.isDestroyed()) {
      win.webContents.reload();
    }
  }, RENDERER_START_TIMEOUT_MS);
}

function clearRendererStartCheck() {
  if (rendererStartTimer !== null) {
    clearTimeout(rendererStartTimer);
    rendererStartTimer = null;
  }
}
const createWindow = async () => {
  // Load the saved display profile first so the window is created at its size. A hidden window
  // created fullscreen may never get the leave-full-screen event on Linux, so resizing it
  // afterwards is not reliable.
  await loadConfig();
  hasSavedGeometry = config.settings.sizeX !== undefined;
  const geometry = getWindowGeometry();
  const isFullScreen = geometry.width <= 0 || geometry.height <= 0;

  mainWindow = new BrowserWindow({
    ...(isFullScreen ? { fullscreen: true } : { ...geometry, fullscreen: false }),
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#000',
    minimizable: false,
    maximizable: false,
    frame: false,
    icon: icon,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      webSecurity: false,
      // The default app menu still binds Ctrl+Shift+I with the menu bar hidden, so turn
      // DevTools off entirely outside development.
      devTools: is.dev,
    },
  });

  // GNOME and some other window managers maximize a new window that is about the size of the
  // monitor or larger, ignoring maximizable: false, and can do it after show() returns. A
  // custom size from the display profile should never be maximized, so undo it when it happens.
  mainWindow.on('maximize', () => {
    const { width, height } = getWindowGeometry();
    if (width > 0 && height > 0) {
      console.debug('[MAIN] Window was maximized, restoring the display profile size');
      applyWindowGeometry(mainWindow);
    }
  });

  mainWindow.on('ready-to-show', () => {
    mainWindow.show();
    // Apply again once shown, as some window managers place a new window themselves
    applyWindowGeometry(mainWindow);
  })

  // Restore the restart-on-crash behaviour the legacy player got from its watchdog process.
  installCrashRecovery(mainWindow);

  // A renderer that loads but never starts playing isn't a crash, so it is watched separately.
  mainWindow.webContents.on('did-finish-load', () => watchRendererStart(mainWindow));

  mainWindow.webContents.on('did-frame-finish-load', (_event, isMainFrame, frameProcessId, frameRoutingId) => {
    setWidgetDisplayTags(isMainFrame, frameProcessId, frameRoutingId);
  });

  // Pages can't open new windows. A new window would sit hidden behind this one, and passing the
  // URL to the OS would let any widget launch a local program. Links that stay in the page still
  // work. The Windows and Linux players block popups the same way.
  mainWindow.webContents.setWindowOpenHandler((details) => {
    console.debug('[MAIN] Blocked a page from opening a new window', { url: details.url });
    return { action: 'deny' };
  });

  mainWindow.setMenuBarVisibility(false);

  // Finish setting up main before the renderer starts loading.
  await init(mainWindow);

  console.debug('[MAIN] > Loading renderer', {
    isDev: is.dev,
    ELECTRON_RENDERER_URL: process.env['ELECTRON_RENDERER_URL'],
  });

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }
};

/**
 * Handle an incoming webhook trigger code by dispatching it to both places an
 * action can be defined:
 *  - the currently playing layout, whose own XLF actions the renderer matches and runs
 *  - the schedule, whose Action events apply under any layout
 *
 * @param triggerCode The trigger code to dispatch
 * @param widgetId Optional widget to target, for layout actions only
 */
const handleTrigger = async function (triggerCode: string, widgetId?: string) {
  if (!triggerCode) {
    return;
  }

  // Dispatch to the currently playing layout's own actions
  mainWindow.webContents.send('trigger-webhook', { triggerCode, widgetId });

  // Dispatch to schedule-level Action events
  const actions = manager?.assessActions() ?? [];
  const match = actions.find(action => action.triggerCode === triggerCode);

  if (!match) {
    console.debug('[MAIN::handleTrigger] > No scheduled action matched', {
      triggerCode,
      eligibleScheduledActions: actions.length,
    });
    return;
  }

  console.debug('[MAIN::handleTrigger] > Matched scheduled action', {
    triggerCode,
    scheduleId: match.scheduleId,
    actionType: match.actionType,
  });

  if (match.actionType === 'navLayout') {
    mainWindow.webContents.send('navigate-to-layout-code', match.layoutCode);
  } else if (match.actionType === 'command') {
    await commandManager.executeCommandByCode(match.commandCode);
  } else {
    console.warn('[MAIN::handleTrigger] > Unsupported scheduled actionType', {
      actionType: match.actionType,
      scheduleId: match.scheduleId,
    });
  }
};

const initXmrEventHandlers = async function () {
  // Bind to some XMR events
  xmr.on('connected', () => {
    console.log('XMR Connected');
  });
  xmr.on('collectNow', () => {
    console.debug('Requesting a collection immediately', { method: 'Xmr::collectNow' });
    xmds.collectNow();
  });
  xmr.on('screenShot', async () => {
    await xmdsMakeScreenshot(xmds, config.getSetting('screenShotSize', 0) ?? 0, faultChannel);
    await xmds.notifyStatus();
  });

  /**
   * Clears stats and logs from database.
   */
  xmr.on('clearStatsAndLogs', async () => {
    console.debug('[XMR::clearStatsAndLogs] Clearing stats and Logs from local database');

    db.deleteAllLogs();
    popStats.clearDB();
  });
  
  /**
   * Handle incoming schedule criteria updates from the CMS via XMR.
   * This includes updates that originated from the API before being relayed by the CMS.
   */
  xmr.on('criteriaUpdate', async (criteriaUpdates) => {
    for (const criteria of criteriaUpdates) {
      const { metric, value, ttl } = criteria;
      scheduleCriteriaManager.addOrReplace(metric, value, ttl);
    }
    console.log('[XMR::criteriaUpdate] - New criteria updates added', criteriaUpdates);

    // Criteria can gate data connector eligibility, so re-assess straight away
    // rather than waiting for the next assessment interval (up to ~10s).
    manager?.assessDataConnectors();
  });

  /**
   * Handles an incoming command identified by a CMS-provided command code.
   */
  xmr.on('commandCodeReceived', async (commandCode) => {
    console.log('[Xmr::commandCodeReceived] - Received a new command', commandCode);
    await commandManager.executeCommandByCode(commandCode);
  });

  /**
   * Handles an incoming webhook trigger from the CMS by routing the trigger code
   * to the current layout's actions and any matching schedule-level Action events.
   */
  xmr.on('triggerWebhook', async (triggerCode: string, widgetId?: string) => {
    console.debug('[XMR::triggerWebhook] Received webhook trigger', { triggerCode, widgetId });
    await handleTrigger(triggerCode, widgetId);
  });

  /**
   * @TODO: This will have a different implementation since required files are stored locally
   * 
   * Handles `dataUpdate` messages and forces the widget data to be downloaded and cached.
   */
  xmr.on('dataUpdate', async (widgetId) => {
    console.debug('[XMR::dataUpdate] Updating widget data file', widgetId);

    const result = await xmds.getData(`${widgetId}`);

    if (!result.ok) {
      console.debug('[XMR::dataUpdate] No widget data received for widget ' + widgetId);
      return;
    }

    const widgetData = result.data;
    const widgetDataKey = getWidgetDataKey(String(widgetId));
    const widgetLocalFile = getWidgetFile(widgetId);

    if (widgetLocalFile === null) {
      // No local file yet — download fresh (e.g. widget data cache not ready during requiredFiles processing).
      console.debug('[XMR::dataUpdate] No local file found, downloading fresh for widget ' + widgetId);
      await downloadWidgetDataFile({
        id: `${widgetId}`,
        type: 'widget',
      } as FileManagerFileType, widgetData, 'success');

      // Notify the widget's rendered iframe via the same rtNotifyData
      // broadcast a data connector's own notifyHost call uses, keyed by
      // widgetId — module templates already listen for their own widgetId.
      mainWindow.webContents.send('notify-widget-data-changed', widgetDataKey);
      return;
    }

    console.debug('[XMR::dataUpdate] Received widget data for widget ' + widgetId, { widgetData });

    await downloadWidgetDataFile({
      id: `${widgetId}`,
      type: 'widget',
    } as FileManagerFileType, widgetData, 'updated');

    mainWindow.webContents.send('notify-widget-data-changed', widgetDataKey);
  });

  /**
   * Handles `purgeAll` event by clearing all files from the local library directory and their
   * database records, then immediately requests a fresh required files list from the CMS.
   */
  xmr.on('purgeAll', async () => {
    // Flag purge as in-progress before the transition delay begins
    setIsPurging(true);

    try {
      // Push splash screen so XLR transitions away from the current layout before files are deleted
      if (manager) {
        manager.layouts = [manager.getSplash()];
        manager.emitter.emit('layouts', [manager.getSplash()]);
        console.debug('[XMR::purgeAll] Changed to splash screen');
      }

      // Give XLR time to switch to the splash screen before wiping the library
      await new Promise(resolve => setTimeout(resolve, 10000));

      console.debug('[XMR::purgeAll] clearing local library');
      await purgeAll();

      // Stop any running data connectors and clear their realtime data; they
      // restart once their scripts are re-downloaded and the next assessment
      // emits them again.
      realtimeDataStore.deleteAll();
      mainWindow.webContents.send('update-data-connectors', []);

      // Reset CRC cache so collect() forces a full re-fetch of requiredFiles and schedule.
      // Without this, collectNow() passes the old CRCs and both requests are skipped.
      xmds.checkRf = null;
      xmds.checkSchedule = null;
      pendingScheduleRefresh = true;

      await xmds.collectNow();
    } finally {
      setIsPurging(false);
    }
  });
}

// Fetches a widget's data from the CMS and saves it.
// force skips the update interval check, for callers already spaced by it.
// verifyLocalFile also checks the saved data is still on disk.
async function dataWidgetUpdate(
  file: RequiredFile,
  options: { force?: boolean; verifyLocalFile?: boolean } = {},
) {
  const saveAs = `${file.id}.json`;

  if (!options.force && isWidgetDataFresh(saveAs, file.updateInterval, options.verifyLocalFile)) {
    console.debug('[MAIN] [dataWidgetUpdate] > Still within its update interval, skipping widget ' + file.id);
    return;
  }

  console.debug('[MAIN] [dataWidgetUpdate] > Updating widget data file for widget ' + file.id);
  const result = await xmds.getData(file.id);

  if (!result.ok) {
    console.debug('[MAIN] [dataWidgetUpdate] > No widget data received for widget ' + file.id);

    // Do not mark it failed: a cooldown ends by itself, and a failed refresh still
    // leaves the old data in place.
    if (!result.rateLimited && !isFileDownloaded(saveAs)) {
      markFileFailed(saveAs);
    }

    return;
  }

  console.debug('[MAIN] [dataWidgetUpdate] > Received updated widget data for widget ' + file.id);

  return await downloadWidgetDataFile((file as unknown) as FileManagerFileType, result.data, 'updated');
}

let screenshotIntervalId: NodeJS.Timeout | null = null;
// The interval the running screenshot timer was started with, in minutes.
let screenshotIntervalMinutes = 0;
const initXmdsEventHandlers = async function (config: Config, xmr: Xmr, win: BrowserWindow) {
  // Bind to some events
  xmds.on('collecting', () => {
    console.debug('[Xmds::on("collecting")] > Collecting Data with collection interval ' +
      config.getSetting('collectionInterval', 60) + ' seconds'
    );
    console.debug('[Xmds::collecIntervalTime] ' + xmds.collectIntervalTime + ' seconds');
  });
  xmds.on('registered', async (data) => {
    console.debug('[Xmds::on("registered")] > Registered', {
      registerDisplay: data,
      shouldParse: false,
    });

    // The CMS signals a "Transfer to another CMS" request by including newCmsAddress/newCmsKey
    // (the address/key entered by the user in the CMS) in the RegisterDisplay response, rather
    // than via a dedicated XMR command. Their presence is the signal to transfer.
    const newCmsAddress = data.getSetting('newCmsAddress', null) as string | null;
    const newCmsKey = data.getSetting('newCmsKey', null) as string | null;
    if (newCmsAddress && newCmsKey) {
      console.log('[Xmds::on("registered")] > CMS transfer requested', { newCmsAddress });

      await performCmsTransfer(newCmsAddress, newCmsKey, {
        config,
        xmds,
        manager,
        mainWindow,
        db,
        popStats,
        setPendingScheduleRefresh: (value) => { pendingScheduleRefresh = value; },
      });

      return;
    }

    const prevDisplayTags = JSON.stringify(config.displayTags);
    const prevGeometry = JSON.stringify(getWindowGeometry());
    await config.setConfig(data);
    setMouseEnabled(win, config.settings.enableMouse === true);
    setActionBar(win, {
      mode: config.settings.actionBarMode ?? null,
      displayDuration: config.settings.actionBarDisplayDuration ?? null,
    });

    // Apply a changed offset/size from the display profile without waiting for a restart,
    // unless this is the first session after registering, which stays fullscreen.
    if (hasSavedGeometry && JSON.stringify(getWindowGeometry()) !== prevGeometry) {
      applyWindowGeometry(win);
    }

    // Only notify the renderer when tags actually change to avoid unnecessary updates.
    if (JSON.stringify(config.displayTags) !== prevDisplayTags) {
      win.webContents.send('update-display-tags', config.displayTags);
    }

    // Successfully registered with the CMS, so we are no longer running from a cached schedule.
    config.state.usingCachedSchedule = false;

    // Configure SSP now that we have the updated settings (isSspEnabled, hardwareKey)
    if (ssp) {
      ssp.configure(
        config.getSetting('isSspEnabled', false),
        config.cmsUrl || '',
        config.hardwareKey || null,
      );
    }

    // XMDS register was a success, so we should create an XMR instance
    // TODO: Web Sockets are only supported by the CMS if the XMDS version is 7, otherwise ZeroMQ web sockets should be used.
    // Use ws not http 
    if (!config.cmsUrl) {
      return;
    }
    const url = new URL(config.cmsUrl);
    const protocol = url.protocol == 'https:' ? 'wss:' : 'ws:';

    // If the CMS has sent an alternative WS address, use that instead.
    let xmrWebSocketAddress = config.getSetting(
      'xmrWebSocketAddress',
      config.cmsUrl?.replace(url.protocol, protocol) + '/xmr'
    );
    xmr.start(xmrWebSocketAddress, config.getSetting('xmrCmsKey', 'n/a'));
    
    const makeScreenshot = async () => {
      await xmdsMakeScreenshot(xmds, config.getSetting('screenShotSize', 0) ?? 0, faultChannel);
      await xmds.notifyStatus();
    };
    const screenshotRequested = data.getSetting('screenShotRequested', 0);
    console.debug('[Xmds::on("registered")] > screenShotRequested', screenshotRequested);
    // Is there a screenshot request pending which we may have missed via XMR?
    if (screenshotRequested === 1) {
      console.debug('[Xmds::on("registered")] > Pending screenshot request found, capturing desktop and taking screenshot');

      // Wait a bit and process it
      setTimeout(async () => {
        await makeScreenshot();
      }, 1000);
    }

    const screenshotInterval = data.getSetting('screenShotRequestInterval', 0) as number;
    console.debug('[Xmds::on("registered")] > screenShotRequestInterval', {
      screenshotInterval,
      screenshotIntervalId,
    });

    // Registration happens on every collection, so only touch the timer when the CMS
    // changes the interval. Starting one each time would leave every earlier timer running.
    if (screenshotInterval !== screenshotIntervalMinutes) {
      if (screenshotIntervalId !== null) {
        console.debug('[Xmds::on("registered")] > Clearing the existing screenshot interval', {
          screenshotIntervalId,
        });
        clearInterval(screenshotIntervalId);
        screenshotIntervalId = null;
      }

      screenshotIntervalMinutes = screenshotInterval;

      if (screenshotInterval > 0) {
        screenshotIntervalId = setInterval(async () => {
          console.debug('[Xmds::on("registered")] > Regular screenshot request interval triggered, capturing desktop and taking screenshot', {
            screenshotIntervalInMinutes: screenshotInterval,
          });

          await makeScreenshot();
        }, screenshotInterval * 60 * 1000);
      }
    }
  });

  // Saves the list, downloads what is missing and purges what the CMS no longer wants.
  const processRequiredFiles = async (data: RequiredFiles, verifyLocalFiles: boolean) => {
    console.debug('[Xmds::on("requiredFiles")] > Required Files', {
      registerDisplay: data,
      shouldParse: false,
    });

    // Save the list first, so the player knows what it is supposed to have.
    // Only when the CMS reports a change, otherwise it is the same list we already have.
    if (verifyLocalFiles) {
      saveRequiredFilesList(data.files);
    }

    // Start by saving the required files response, so we can replay it when we're offline.
    const libraryPath = config.getSetting('library');
    await fs.writeFile(
      join(libraryPath, 'requiredFiles.json'),
      JSON.stringify(data, null, 2),
    );

    // Set initial media inventory report
    await xmds.submitMediaInventory(
      await data.composeMediaInventory(file => isFileDownloaded(requiredFileName(file)))
    );

    // TODO: implement an Electron specific LibraryManager to keep track of and download these files.
    // Skip if 'purgeAll' is in progress
    if (!isPurging) {
      // The CMS decides how many of these may run at once.
      const maxConcurrentDownloads = config.getSetting('maxConcurrentDownloads', 2) as number;

      console.debug('[Xmds::on("requiredFiles")] > Starting downloads', {
        fileCount: data.files.length,
        maxConcurrentDownloads,
      });

      // SSP creatives wait while these download, so they never hold up scheduled content.
      setRequiredFilesDownloading(true);
      await runWithConcurrency(data.files, maxConcurrentDownloads, async (file) => {
        // Skip if 'purgeAll' is in progress mid-iteration
        if (isPurging) {
          console.debug('[Xmds::on("requiredFiles")] > Skip downloading: ' + file.saveAs + ', purgeAll is in progress.');
          return null;
        }

        // Download it.
        if (file.download == 'http') {
          console.log('[Xmds::on("requiredFiles")] > Downloading: ' + file.saveAs)
          return await downloadFile((file as unknown) as FileManagerFileType);
        } else if (file.download == 'xmds' && file.saveAs) {
          // The CMS sends these through GetFile/GetDependency rather than a link.
          console.log('[Xmds::on("requiredFiles")] > Downloading over XMDS: ' + file.saveAs)
          return await downloadFile(
            (file as unknown) as FileManagerFileType,
            (requested, offset, length) => xmds.getFile(requested, offset, length),
          );
        } else if (file.type === 'resource') {
          // Resources carry no md5, so the CMS's updated timestamp is what decides
          // whether ours is stale.
          if (isResourceUpToDate(file, verifyLocalFiles)) {
            console.debug('[Xmds::on("requiredFiles")] > Resource up to date, skipping: ' + resourceFileName(file));
            return null;
          }

          const result = await xmds.getResource(file);

          if (!result.ok) {
            // Do not mark it failed while it is only waiting on a cooldown.
            if (!result.rateLimited) {
              markFileFailed(resourceFileName(file));
            }

            return null;
          }

          return await downloadResourceFile((file as unknown) as FileManagerFileType, result.data);
        } else if (file.type === 'widget') {
          return dataWidgetUpdate(file, { verifyLocalFile: verifyLocalFiles });
        } else {
          return null;
        }
      }).finally(() => setRequiredFilesDownloading(false));
    }

    // After a purge all, re-emit the schedule event so update-unique-layouts is re-sent with
    // correct paths now that files are back in the DB and are downloaded in local libraries.
    if (pendingScheduleRefresh) {
      pendingScheduleRefresh = false;
      if (schedule) {
        xmds.emitter.emit('schedule', schedule);
      }
    }

    // After all files have been processed, keep track of widget files and set up regular updates for them if required based on the updateInterval property.
    data.updateDataWidgets(async (file) => {
      // This timer is already spaced by the widget's update interval.
      await dataWidgetUpdate(file, { force: true });
    });

    // Update media inventory as files are downloaded
    await xmds.submitMediaInventory(
      await data.composeMediaInventory(file => isFileDownloaded(requiredFileName(file))),
    );

    // Clean up files marked for purge
    if (data.purge?.length) {
      console.debug('[Xmds::on("requiredFiles")] purge list received', {
        purgeCount: data.purge.length,
        purgeItems: data.purge.map(p => p.storedAs),
        method: 'XMDS::requiredFiles',
      });
      purge(data.purge);
    }

    // Count how many of the required files are present in local storage.
    // A file gets a row as soon as the CMS lists it, so check the status, not just the row.
    const inventory = getDownloadedFiles();
    const inventoryNames = new Set(
      inventory
        .filter(f => isDownloadedStatus((f as { status: string }).status))
        .map(f => (f as { name: string }).name)
    );
    config.state.requiredFilesCount = data.files.length;

    const missingFiles = data.files.filter(file => !inventoryNames.has(requiredFileName(file)));

    config.state.downloadedFilesCount = data.files.length - missingFiles.length;
    config.state.missingFiles = missingFiles.map(file => requiredFileName(file));

    await manager?.checkGlobalDependencies();
  };

  // One pass over the required files at a time. The collection that emits this does not wait
  // for the downloads, so the next one can arrive while they are still running, and would
  // start the same downloads again. A list that arrives then waits for the running pass to
  // end. Only the newest waiting list is kept, since it is what the CMS wants now.
  let requiredFilesRunning = false;
  let waitingRequiredFiles: { data: RequiredFiles; verifyLocalFiles: boolean } | null = null;

  xmds.on('requiredFiles', async (data, verifyLocalFiles) => {
    if (requiredFilesRunning) {
      console.debug('[Xmds::on("requiredFiles")] > Downloads still running, will process the new list after them');
      waitingRequiredFiles = {
        data,
        // A list fetched because the CMS changed has to check the disk, even if a later one would not.
        verifyLocalFiles: verifyLocalFiles || (waitingRequiredFiles?.verifyLocalFiles ?? false),
      };
      return;
    }

    requiredFilesRunning = true;
    let next: typeof waitingRequiredFiles = { data, verifyLocalFiles };

    try {
      while (next) {
        try {
          await processRequiredFiles(next.data, next.verifyLocalFiles);
        } catch (error) {
          console.error('[Xmds::on("requiredFiles")] > Processing the required files failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }

        next = waitingRequiredFiles;
        waitingRequiredFiles = null;
      }
    } finally {
      requiredFilesRunning = false;
    }
  });

  xmds.on('schedule', async (data) => {
    // Log once when a live schedule comes in after the player was running from a cached one.
    if (!data.fromCache && schedule?.fromCache) {
      console.debug('[MAIN] Live schedule received from CMS; switching from cached schedule to live schedule.');
    }
    schedule = data;
    console.debug('[Xmds::on("schedule")] > Schedule', {
      schedule: data,
      shouldParse: false,
    });

    // Only save to disk when it came from the CMS. Skipping this for a cached schedule
    // prevents the schedule listener from writing the same file back to itself during an offline boot restore.
    if (!data.fromCache) {
      const libraryPath = config.getSetting('library');
      await fs.writeFile(join(libraryPath, 'schedule.xml'), data.rawXml);
    }

    // Update schedule of ScheduleManager
    const scheduleLayouts = buildScheduleLayouts(schedule);

    mainWindow.webContents.send('update-unique-layouts', scheduleLayouts);

    // New schedule from XMDS, update the schedule manager
    manager.update(schedule).then(() => {
      console.debug('>>>> XLR.debug Schedule updated', { schedule });
      manager.isAssessing = false;
    });

    // Check if the current schedule contains any weather-based criteria.
    // If found, enable the weather flag so XMDS fetches weather updates
    // automatically on the next collection interval.
    const hasWeatherCriteria = schedule.layouts.some((layout: any) =>
      Array.isArray(layout.criteria) &&
      layout.criteria.some((c: any) => c.type === 'weather')
    );
    xmds.setGetWeatherData(hasWeatherCriteria);
    
    // Schedule time-based commands from the CMS schedule, if any
    const validScheduledCommands = await manager.assessCommands();

    commandManager.scheduleCommands(validScheduledCommands);
  });

  xmds.on('submitLogs', async () => {
    console.debug('[Xmds::on("submitLogs")] > Submitting Logs');
    if (db) {
      console.debug('[Xmds::on("submitLogs")] > Database is available, submitting logs from DB');
      await xmds.submitLogs(db);
    }
  });

  xmds.on('submitStats', async () => {
    console.debug('[Xmds::on("submitStats")] > Submitting Stats');
    if (db) {
      console.debug('[Xmds::on("submitStats")] > Database is available, submitting stats from DB');

      const stats = popStats.getStats(50);

      if (stats.length === 0) {
        console.debug('[Xmds::submitStats] > No stats to submit');
        return;
      }

      const recordGeoLocation = config.getSetting('isRecordGeoLocationOnProofOfPlay', false) === true;
      let statsXmlString = '';
      stats.map((stat) => {
        statsXmlString += submitStatXmlString(stat, recordGeoLocation);
      });

      xmds.submitStats(statsXmlString).then((success) => {

        console.debug('[Xmds::submitStats] Stats submitted to CMS');
        // If response succeeded, then delete pushed logs 
        if (success === true) { 
          console.log('[Xmds::submitStats] Deleting pushed stats, count = ' + stats.length);

          popStats.clearSubmitted(stats);

          console.log('[Xmds::submitStats] Deleted pushed stats');
        }
      });
    }
  });

  /**
   * Handles incoming weather criteria updates received from the CMS via XMDS.
   * These updates are stored locally with a TTL slightly longer than the collection interval.
   */
  xmds.on('weatherCriteriaUpdates', async (criteriaUpdates: Record<string, any>) => {
    // Add a TTL slightly longer (+30 seconds) than the collection interval
    const ttl = (xmds.collectIntervalTime ?? 300) + 30;

    for (const [metric, value] of Object.entries(criteriaUpdates)) {
      scheduleCriteriaManager.addOrReplace(metric, value, ttl)
    }
    console.log('[Xmds::weatherCriteriaUpdates] - New weather criteria updates added', {criteriaUpdates});
  })

  let isReportingFaults = false;
  xmds.on('reportFaults', async () => {
    if (isReportingFaults) return;
    isReportingFaults = true;
    try {
      console.debug('[Xmds::on("reportFaults")] > Reporting Faults');
      await xmds.reportFaults(faults.toJson());
    } finally {
      isReportingFaults = false;
    }
  });

  xmds.on('collected', () => {
    config.state.nextScheduleUpdate = DateTime.now().plus({ seconds: xmds.collectIntervalTime });
  });
};

const initSspEventHandlers = async function () {
  if (ssp) {
    ssp.on('shareOfVoiceChanged', async (shareOfVoice, averageDuration) => {
      if (manager) {
        await manager.updateSspSov(shareOfVoice, averageDuration);
      }
    });
  }
}

// Set once the player has started, see mainFunctions.run().
let playerStarted = false;

const mainFunctions = {
  run: async ({ context }: MainCallbackType) => {
    const win = mainWindow;

    // The renderer calls this every time it loads, and it reloads after a refresh command or
    // a change of CMS. Starting again would register every event handler and timer a second
    // time, so a later call only collects, which picks up a CMS that has just changed.
    if (playerStarted) {
      console.debug('[MAIN] mainFunctions.run() > Already started, collecting now', { context });
      xmds.collectNow();
      return;
    }

    playerStarted = true;
    // We are configured so continue starting the rest of the application.
    console.log('Configured.');

    // If a CMS transfer was interrupted (e.g. by a crash) before it could be confirmed, resume
    // targeting the new CMS from the very first boot cycle onwards.
    if (config.pendingCmsTransfer) {
      const pending = config.pendingCmsTransfer;

      if (isValidCmsTarget(pending.cmsUrl) && isValidCmsTarget(pending.cmsKey)) {
        config.setCms(pending.cmsUrl, pending.cmsKey);
      } else {
        // Nothing to resume towards, and pointing at it would leave the player unable to
        // collect. Drop it so this boot proceeds against the CMS we're already configured for.
        console.error('[Main] Discarding pending CMS transfer with an invalid address/key', {
          pending,
        });
        await config.clearPendingCmsTransfer();
      }
    }

    if (!xmds) {
      // Configure XMDS
      xmds = new Xmds(config);

      await xmds.getSchemaVersion();

      // Put license checking here
    }

    // Configure XMR
    if (!xmr) {
      xmr = new Xmr(config.xmrChannel || 'unknown');
      // Initialize XMR
      await xmr.init();
    }

    // Initialize SSP if enabled in settings
    if (!ssp) {
      ssp = new Ssp(config);
    }

    if (!manager) {
      manager = new ScheduleManager(schedule, config, faults);

      manager.on('layouts', async (layouts) => {
        console.debug({
          method: 'manager::layouts',
          message: 'updated layout loop received with ' + layouts.length + ' layouts'
        });

        const _layouts = layouts.reduce((arr: InputLayoutType[], item) => {
          // SSP layout: no file on disk, send a placeholder so XLR can fire adRequest
          if (item instanceof SspLayout) {
            const sspLayoutItem = item as SspLayout;

            return [...arr, sspLayoutItem];
          }

          // Splash screen has no DB record, pass it directly so XLR receives `layoutId: 0`
          if (item.file === 0) {
            return [...arr, {
              layoutId: 0,
              path: '0.xlf',
              shortPath: '0.xlf',
              response: item.response ?? '',
              scheduleId: -1,
            }];
          }

          const layoutFile = getLayoutFile(item.file) as LocalFile;
          let _collection = [...arr];

          if (layoutFile) {
            _collection = [
              ...arr,
              {
                layoutId: item.file,
                path: layoutFile?.name || '',
                shortPath: layoutFile?.name || '',
                response: item.response ?? '',
                scheduleId: 'scheduleId' in item ? (item as Layout).scheduleId : -1,
                code: layoutFile.localPath ? extractLayoutCode(layoutFile.localPath) : undefined,
                cyclePlayback: 'cyclePlayback' in item ? (item as Layout).cyclePlayback : undefined,
                groupKey: 'groupKey' in item ? (item as Layout).groupKey : undefined,
                playCount: 'playCount' in item ? (item as Layout).playCount : undefined,
                duration: layoutDuration(item),
              },
            ];
          }

          return _collection;
        }, []);

        console.debug('[MAIN::manager.on("layouts")] > Sending updated layout loop to renderer', { layouts: _layouts });

        // XLR resolves the loop against this list, so it has to arrive first.
        // On a fresh install the schedule arrives before any layout file has
        // downloaded, so the buildScheduleLayouts() call in the 'schedule'
        // handler skips every layout and XLR is left with an empty
        // uniqueLayouts map. By the time the files land and the loop changes,
        // nothing has re-sent that list, so XLR's getLayout() returns undefined
        // for every entry in this loop and playback silently falls back to the
        // splash - with no further loop change to recover from. Re-send it
        // alongside the loop so the two always agree.
        if (schedule) {
          win.webContents.send('update-unique-layouts', buildScheduleLayouts(schedule));
        }

        // Send updated layout loop to XLR
        win.webContents.send('update-loop', _layouts);
      });

      manager.on('overlays', async (overlays) => {
        console.debug({
          method: 'manager::overlays',
          message: 'updated overlay loop received with ' + overlays.length + ' overlays'
        });
        
        const _overlays = overlays.reduce((arr: InputLayoutType[], item) => {
          const layoutFile = getLayoutFile(item.file) as LocalFile;
          let _collection = [...arr];

          console.debug('[MAIN] manager.on("overlays") update-overlays', {
            layoutFile,
            item,
          })

          if (layoutFile) {
            _collection = [
              ...arr,
              {
                layoutId: item.file,
                path: layoutFile?.name || '',
                shortPath: layoutFile?.name || '',
                response: item.response ?? '',
                scheduleId: 'scheduleId' in item ? (item as Layout).scheduleId : -1,
                isOverlay: item.isOverlay,
              },
            ];
          }

          return _collection;
        }, []);

        // Send updated overlay loop to XLR
        win.webContents.send('update-overlays', _overlays);
      });

      // Caches localPath → verified md5. When the expected md5 hasn't changed
      // since the last successful check, skip the file read entirely.
      const verifiedConnectorMd5s = new Map<string, string>();

      manager.on('dataConnectors', async (connectors) => {
        // Build the payload the renderer's connector host needs. For each
        // eligible connector, verify the on-disk script against the
        // CMS-advertised md5 before handing it to the renderer to execute.
        // This is the execution-time integrity gate — the native-player
        // equivalent of the ChromeOS service-worker cache integrity check, and
        // defence-in-depth over the download-time verification.
        const payload: DataConnectorPayload[] = [];

        for (const connector of connectors) {
          const file = getFileByName(connector.js);

          if (!file || !isDownloadedStatus(file.status) || !file.localPath || !file.md5) {
            // Script not downloaded yet — it arrives via the normal
            // required-files flow; the next assessment tick will retry.
            console.debug('[MAIN::manager.on("dataConnectors")] > Connector script not ready, skipping', {
              dataSetId: connector.dataSetId,
              js: connector.js,
            });
            continue;
          }

          if (verifiedConnectorMd5s.get(file.localPath) !== file.md5) {
            try {
              const __t0 = performance.now(); // [DIAG]
              const __buf = await fs.readFile(file.localPath);
              const __d = (globalThis as any).__dcDiag; // [DIAG]
              if (__d) { __d.md5N++; __d.md5Bytes = __buf.length; const __dt = performance.now() - __t0; if (__dt > __d.md5MaxMs) __d.md5MaxMs = __dt; }
              const actualMd5 = createHash('md5').update(__buf).digest('hex');
              if (actualMd5 !== file.md5) {
                console.error('[MAIN::manager.on("dataConnectors")] > Connector script failed integrity check, skipping', {
                  dataSetId: connector.dataSetId,
                  js: connector.js,
                });
                verifiedConnectorMd5s.delete(file.localPath);
                continue;
              }
              verifiedConnectorMd5s.set(file.localPath, file.md5);
            } catch (e) {
              console.error('[MAIN::manager.on("dataConnectors")] > Could not read connector script, skipping', {
                dataSetId: connector.dataSetId,
                js: connector.js,
                error: (e as Error)?.message ?? String(e),
              });
              continue;
            }
          }

          payload.push({
            dataSetId: connector.dataSetId,
            scheduleId: connector.scheduleId,
            dataParams: connector.dataParams,
            js: connector.js,
            md5: file.md5,
          });
        }

        console._log('[MAIN::manager.on("dataConnectors")] > Sending data connectors to renderer', {
          count: payload.length,
          payload,
        });
        win.webContents.send('update-data-connectors', payload);
      });

      await manager.start(10);
    }

    // Register local commands
    await registerLocalCommands({
      xmds,
      win,
    });

    // Supply the values command strings resolve their macros and tags against. Read through
    // getters rather than passed by value, so a command picks up tags refreshed by a later
    // collection, and the position as it stands when the command fires.
    setMacroContext({
      getTags: () => config.displayTags,
      getLocation: () => geoLocationManager.getCurrentLocation(),
    });

    // Bind event handlers
    await initXmrEventHandlers();
    await initXmdsEventHandlers(config, xmr, win);
    await initSspEventHandlers();

    // Retry a CMS transfer that didn't finish (e.g. app crash mid-transfer) before this boot.
    if (config.pendingCmsTransfer) {
      const pending = config.pendingCmsTransfer;
      await performCmsTransfer(pending.cmsUrl, pending.cmsKey, {
        config,
        xmds,
        manager,
        mainWindow: win,
        db,
        popStats,
        setPendingScheduleRefresh: (value) => { pendingScheduleRefresh = value; },
      });
    }

    // Delete faults on app start/reboot
    faults.clearDB('MAIN');

    // Periodically check for expired faults and delete it
    faults.clear();

    // Refresh the status window every 5 seconds while it is open.
    // collectAndPushStatus is also called immediately when the window is shown,
    // so the first render is never blank.
    setInterval(async () => {
      if (!statusWindowVisible) return;
      await collectAndPushStatus(win);
    }, 5000);

    // Always try the live CMS schedule first. The cached schedule.xml is only used as a
    // fallback if the first collection completes without getting a live schedule (i.e. offline).
    let liveScheduleReceived = false;
    let firstCollectionHandled = false;

    // Temporary listener just to track whether a live schedule arrived during the first collect.
    const removeScheduleFlagListener = xmds.on('schedule', (data: Schedule) => {
      if (!data.fromCache) liveScheduleReceived = true;
    });

    const removeCollectedListener = xmds.on('collected', async () => {
      // Only run this once, on the very first collect cycle after startup.
      if (firstCollectionHandled) return;
      firstCollectionHandled = true;
      removeScheduleFlagListener();
      removeCollectedListener();

      if (!liveScheduleReceived) {
        // CMS was unreachable, try to restore from the last saved schedule on disk.
        let rawXml: string | undefined;
        try {
          const libraryPath = config.getSetting('library');
          rawXml = await fs.readFile(join(libraryPath, 'schedule.xml'), 'utf8');
        } catch {
          console.debug('[MAIN] No cached schedule found, waiting for CMS.');
        }

        if (rawXml !== undefined) {
          try {
            const cachedSchedule = new Schedule(rawXml);
            await cachedSchedule.parse();
            // Mark as cached so the schedule listener does not re-write the same file to disk.
            cachedSchedule.fromCache = true;
            xmds.emitter.emit('schedule', cachedSchedule);
            config.state.usingCachedSchedule = true;
            console.debug('[MAIN] Network unavailable, restored schedule from cache.');
          } catch {
            console.warn('[MAIN] Cached schedule.xml exists but could not be parsed.');
          }
        }
      }
    });

    xmds.start(config.getSetting('collectionInterval', 60));

    console.debug('[MAIN] mainFunctions.run() > context', context);
    // Start app through renderer
    if (context === 'main') {
      appConfig = JSON.parse(config.toJson());
      win.webContents.send('configure', appConfig);
    }

    console.debug('[MAIN::mainFunctions::run]', {
      config,
      appConfig,
    });

  }
};

const init = async (win: BrowserWindow) => {
  // Configure IPC
  configureIpc(win);

  // Remote control keys that open the status window
  configureRemoteInput(win);

  // Cursor visibility in widget iframes, and mouse movement for the nav bar
  configureMouse(win);

  // TODO: Configure a new folder for local files.
  configureFileManager();

  // Player API and static file serving
  configureExpress();

  // Also applies the proxy config, if any was migrated — see loadConfig() for why that
  // lives there rather than here.
  appConfig = await loadConfig();

  state.version = config.version ?? '';
  state.cmsUrl = config.cmsUrl ?? '';
  state.deviceName = config.displayName ?? '';

  // Start resolving the device's location via IP geolocation
  geoLocationManager.start();

  console.debug('[MAIN] init > config', {
    config,
    appConfig,
  });

  // On Wayland the player cannot capture the screen itself, so a user supplied task
  // writes screenshots into this directory for us to submit. Create it up front and log
  // the path, so it does not have to be guessed at when setting that task up.
  if (isWayland()) {
    console.log(`[MAIN] init > Screenshots will be read from ${ensureScreenshotDir()}`);
  }

  // // eslint-disable-next-line max-len
  // console.log(`Version: ${appConfig.version}, hardwareKey: ${appConfig.hardwareKey}`);

  // console.debug('isConfigured', appConfig.isConfigured);
  // console.debug('[MAIN] init > config', appConfig);

  // // Are we configured?
  // if (!appConfig.isConfigured) {
  //   console.log('Not configured, showing configuration page');

  //   // Switch to the configuration page in the renderer.
  //   win.webContents.send('configure', appConfig);
  // } else {
  //   mainFunctions.run(win, config);
  // }
};

app.whenReady().then(() => {
  // Keep the display on. A signage screen gets no input, so the OS would otherwise blank it
  // or start the screensaver.
  powerSaveBlocker.start('prevent-display-sleep');

  // Set app user model id for windows
  electronApp.setAppUserModelId('com.electron')

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  /**
   * Removes the `frame-ancestors` directive from a Content-Security-Policy value so the
   * document can be embedded anywhere. Returns null when nothing remains of the policy.
   */
  const stripCspFrameAncestors = (csp: string): string | null => {
    const remaining = csp
      .split(';')
      .map((directive) => directive.trim())
      .filter((directive) => directive.length > 0 && !/^frame-ancestors\b/i.test(directive));

    return remaining.length === 0 ? null : remaining.join('; ');
  };

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    // X-Frame-Options and the CSP frame-ancestors directive only affect documents shown inside
    // a frame. There is nothing to change on any other resource (scripts, XHR, images, fonts),
    // so only touch sub-frame responses and pass everything else through untouched.
    if (details.resourceType !== 'subFrame') {
      callback({});
      return;
    }

    const rendererUrl = process.env['ELECTRON_RENDERER_URL'];

    // Set these headers on the player's own documents only. Third party responses (a site
    // shown in a Webpage widget) keep their own headers except for framing restrictions.
    const isPlayerContent = details.url.startsWith('file://')
      || details.url.startsWith('http://localhost:9696')
      || (is.dev && Boolean(rendererUrl) && details.url.startsWith(rendererUrl as string));

    const responseHeaders: Record<string, string[]> = { ...details.responseHeaders };

    if (isPlayerContent) {
      responseHeaders['Content-Security-Policy'] = [
        // Permissive by design: the player renders arbitrary CMS content (widgets, HTML
        // packages, embedded code) that may load scripts, styles, fonts, media, data and
        // frames from any site, so no directive is narrowed. Every other directive falls
        // back to default-src. `*` matches any http(s)/ws(s) origin, including the local
        // file server, but not data: or blob:, so those are listed explicitly (blob: is
        // needed for in-memory media and the pdf.js worker in CMS widget bundles).
        "default-src * 'self' data: blob: 'unsafe-inline' 'unsafe-eval';",
      ];
      // 'Access-Control-Allow-Origin': ['http://localhost:5173'],  // Allow any domain to access
      responseHeaders['Access-Control-Allow-Methods'] = ['GET, POST, PUT, DELETE, OPTIONS'];  // Allowed methods
      responseHeaders['Access-Control-Allow-Headers'] = ['Content-Type, Authorization', 'x-preview-jwt'];  // Allowed headers
    } else {
      // A third party page (e.g. a Webpage widget target) is embedded in an iframe that sits
      // under the player's top-level file:// page. A site that refuses framing can't render:
      // X-Frame-Options, or a CSP frame-ancestors value such as 'none'/'self'/an allowlist,
      // blocks under any top-level origin, and even `*` fails because it does not match a
      // file:// ancestor. CSP is not enforced in report-only mode, and there is no security
      // boundary to protect here (a widget already controls the whole screen), so drop just the
      // framing-restriction headers/directives and leave every other header the site sent alone.
      for (const headerName of Object.keys(responseHeaders)) {
        const lower = headerName.toLowerCase();
        if (lower === 'x-frame-options' || lower === 'frame-options') {
          delete responseHeaders[headerName];
        } else if (lower === 'content-security-policy') {
          const stripped = responseHeaders[headerName]
            .map((value) => stripCspFrameAncestors(value))
            .filter((value): value is string => value != null);
          if (stripped.length === 0) {
            delete responseHeaders[headerName];
          } else {
            responseHeaders[headerName] = stripped;
          }
        }
      }
    }

    callback({ responseHeaders });
  });
  session.defaultSession.setPermissionRequestHandler((_, permission, callback) => {
    if (permission === 'geolocation') {
      callback(true); // Approve geolocation permission requests
    } else {
      callback(false); // Deny all other permission requests
    }
  });

  // Install dev tools extension.
  if (is.dev) {
    installExtension(JQUERY_DEBUGGER)
      .then((ext) => console.log(`Added Extension:  ${ext.name}`))
      .catch((err) => console.log('An error occurred: ', err));
  }

  // Start with the desktop session on real installs, as the legacy player's desktop entry did.
  if (!is.dev) {
    ensureAutostartEntry();
  }

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
