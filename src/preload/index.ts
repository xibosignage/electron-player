/*
 * Copyright (c) 2025 Xibo Signage Ltd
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
// @ts-ignore
import { contextBridge, ipcRenderer } from 'electron/renderer';
import { createExtendedConsole, registerConfigAdapter, serializeArgs } from '../shared/console/ExtendedConsole';
import { ApiHandler, ConfigData, PlayerAPI } from '../shared/types';
import { IXlrEvents } from '@xibosignage/xibo-layout-renderer';

// Create renderer console that forwards logs to main via IPC
const extendedConsole = createExtendedConsole({
  context: 'renderer',
  sendToMain: (level, args) => {
    const logMessage = serializeArgs(args, level);
    ipcRenderer.invoke('renderer-log', level, logMessage);
  },
});

registerConfigAdapter({ getConfig: () => ipcRenderer.invoke('get-config') });

// Replace global console in renderer
(globalThis as any).console = extendedConsole;

contextBridge.exposeInMainWorld('__extendedConsole', extendedConsole);

const apiHandler: ApiHandler = {
  loadConfig: () => {
    return ipcRenderer.invoke('load-config');
  },
  xmdsTryRegister: async (config: ConfigData) => {
    const response = await ipcRenderer.invoke('xmds-try-register', config);

    if (!response.success && response.error) {
      // Main sends Errors, plain objects and bare strings, so read all three shapes.
      const reason = typeof response.error === 'string'
        ? response.error
        : response.error.message;

      throw new Error(reason || 'Could not connect to the CMS.');
    }

    return response.data;
  },
  getConfig: () => ipcRenderer.invoke('get-config'),
  executeXlrEvent: (eventName: keyof IXlrEvents, payload: any) => ipcRenderer.invoke('execute-xlr-event', { eventName, payload }),
  sspGetAd: () => ipcRenderer.invoke('ssp-get-ad'),
  sspReportImpression: (urls: string[], duration: number, lat: number | null, lng: number | null) =>
    ipcRenderer.invoke('ssp-report-impression', { urls, duration, lat, lng }),
  sspReportError: (urls: string[], code: number) =>
    ipcRenderer.invoke('ssp-report-error', { urls, code }),
  sspGetWidgetAd: (partnerId: string) =>
    ipcRenderer.invoke('ssp-get-widget-ad', partnerId),
  sspReportWidgetImpression: (urls: string[], duration: number) =>
    ipcRenderer.invoke('ssp-report-widget-impression', urls, duration),
  findLayoutByCode: (code: string) =>
    ipcRenderer.invoke('find-layout-by-code', code),

  // Data connector (renderer → main)
  realtimeSet: (dataKey: string, dataSetId: number, data: string) =>
    ipcRenderer.invoke('realtime-set', { dataKey, dataSetId, data }),
  realtimeClear: (dataSetId: number) =>
    ipcRenderer.invoke('realtime-clear', dataSetId),
  connectorCriteria: (metric: string, value: any, ttl?: number) =>
    ipcRenderer.invoke('connector-criteria', { metric, value, ttl }),
  connectorRequest: (path: string, options: { method?: string; headers?: Record<string, string>; data?: string }) =>
    ipcRenderer.invoke('connector-request', { path, ...options }),
}

contextBridge.exposeInMainWorld('apiHandler', apiHandler);

const playerApi: PlayerAPI = {
  // Main to render
  onConfigure: (callback) => ipcRenderer.on('configure', (_event, config: ConfigData) => callback(config)),
  onStateChange: (callback) => ipcRenderer.on('state-change', (_event, value) => callback(value)),
  onUpdateLoop: (callback) => ipcRenderer.on('update-loop', (_event, value) => callback(value)),
  onUpdateUniqueLayouts: (callback) => ipcRenderer.on('update-unique-layouts', (_event, value) => callback(value)),
  onUpdateOverlays: (callback) => ipcRenderer.on('update-overlays', (_event, value) => callback(value)),
  onShowStatusWindow: (callback) => ipcRenderer.on('showStatusWindow', (_event, timeout) => callback(timeout)),
  onTriggerWebhook: (callback) => ipcRenderer.on('trigger-webhook', (_event, payload) => callback(payload)),
  onNavigateToLayoutCode: (callback) => ipcRenderer.on('navigate-to-layout-code', (_event, layoutCode) => callback(layoutCode)),
  onXlrExpireWidget: (callback) => ipcRenderer.on('xlr-expire-widget', (_event, widgetId) => callback(widgetId)),
  onXlrExtendWidgetDuration: (callback) => ipcRenderer.on('xlr-extend-widget-duration', (_event, widgetId, duration) => callback(widgetId, duration)),
  onXlrSetWidgetDuration: (callback) => ipcRenderer.on('xlr-set-widget-duration', (_event, widgetId, duration) => callback(widgetId, duration)),
  onUpdateDisplayTags: (callback) => ipcRenderer.on('update-display-tags', (_event, tags) => callback(tags)),
  onUpdateMouseEnabled: (callback) => ipcRenderer.on('update-mouse-enabled', (_event, enabled) => callback(enabled)),
  onUpdateActionBar: (callback) => ipcRenderer.on('update-action-bar', (_event, settings) => callback(settings)),
  onMouseMoved: (callback) => ipcRenderer.on('mouse-moved', () => callback()),
  onUpdateDataConnectors: (callback) => ipcRenderer.on('update-data-connectors', (_event, connectors) => callback(connectors)),
  onNotifyWidgetDataChanged: (callback) => ipcRenderer.on('notify-widget-data-changed', (_event, widgetId) => callback(widgetId)),

  // Render to main
  openChildWindow: (url) => ipcRenderer.send('open-child-window', url),
  initFaults: (faults) => ipcRenderer.send('initFaults', faults),
  notifyStatusWindowVisibility: (visible: boolean) => ipcRenderer.send('status-window-visibility', visible),
  notifyRendererReady: () => ipcRenderer.send('renderer-ready'),
  setCursorVisible: (visible: boolean) => ipcRenderer.send('cursor-visibility', visible),

  // Broadcast channel for stats
  sendStatsBCMessage: (payload: any) => ipcRenderer.send('stats-bc-message', payload),
  onStatsBCMessage: (callback: (payload: any) => void) => {
    ipcRenderer.on('stats-bc-message', (_event, payload) => callback(payload));
  },

  // Broadcast channel for faults
  reportFault: (faultData: any) => ipcRenderer.send('report-fault', faultData),
  onReportFault: (callback: (faultData: any) => void) => {
    ipcRenderer.on('report-fault', (_event, faultData) => callback(faultData));
  },

  requestCallback: async () => {
    return await ipcRenderer.invoke('request-callback');
  },
  invokeCallback: async (callbackName, ...args) => {
    return await ipcRenderer.invoke('invoke-callback', {
      callbackName,
      args,
    });
  },
};

contextBridge.exposeInMainWorld('playerAPI', playerApi);
