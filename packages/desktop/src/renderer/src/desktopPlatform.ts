import { recordArmsCustomEventForE2E } from "@kanbanos/ui";
import {
  DesktopCommandIds,
  buildLocalMediaPreviewUrl,
  resolveLocaleFromLanguageTag,
  unwrapRemoteWorkspaceBindResult,
  type IPlatformService,
} from "@kanbanos/shared";

import { desktopBrowserPlatformBridge } from "./desktopBrowserPlatformBridge.js";
import { registerAppControlNavigationHandler } from "#src/app-control-navigation/renderer.js";
import { createDesktopPluginSandboxPlatform } from "./plugin-sandbox/desktopPluginSandboxPlatform.js";

export function createDesktopPlatform(options: {
  isLocalDevelopmentRuntime: boolean;
}): IPlatformService {
  return {
    onAppControlNavigation: (handler) =>
      registerAppControlNavigationHandler(
        {
          subscribe: (listener) => window.kanbanos.onAppControlNavigationMessage(listener),
          register: (generation) =>
            window.kanbanos.sendAppControlNavigation({ type: "register", generation }),
          unregister: (generation) =>
            window.kanbanos.sendAppControlNavigation({ type: "unregister", generation }),
          reply: (message) =>
            window.kanbanos.sendAppControlNavigation({ type: "result", ...message }),
        },
        handler,
        crypto.randomUUID(),
      ),
    canSelectFilePath: true,
    canOpenLocalFiles: true,
    pluginSandbox: createDesktopPluginSandboxPlatform(),
    createLocalMediaPreviewUrl: buildLocalMediaPreviewUrl,
    isLocalDevelopmentRuntime: options.isLocalDevelopmentRuntime,
    selectDirectory: () => window.kanbanos.selectDirectory(),
    updateDataBaseDir: (dataBaseDir) => window.kanbanos.updateDataBaseDir(dataBaseDir),
    selectDirectories: () => window.kanbanos.selectDirectories(),
    selectFile: () => window.kanbanos.selectFile(),
    selectFiles: () => window.kanbanos.selectFiles?.() ?? Promise.resolve([]),
    createTempTextAttachment: (payload) => window.kanbanos.createTempTextAttachment(payload),
    materializeWorkflowArtifactFile: (payload) =>
      window.kanbanos.materializeWorkflowArtifactFile(payload),
    onRemoteConnectionLog: (handler) => window.kanbanos.onRemoteConnectionLog(handler),
    onRemoteSessionClosed: (handler) => window.kanbanos.onRemoteSessionClosed(handler),
    // Source 自动重连会替换 logical session；统一由 preload bridge 转发换代事件。
    onRemoteSessionReconnected: (handler) =>
      window.kanbanos.onRemoteSessionReconnected?.(handler) ?? (() => {}),
    activateOrSetWorkspace: (path) =>
      window.kanbanos.activateOrSetWorkspace?.(path) ?? Promise.resolve({ activated: false }),
    connectRemote: (remoteOptions, requestId, context) =>
      window.kanbanos.connectRemote(remoteOptions, requestId, context),
    requestSourceSettingsAttachment: (sourceServerId) =>
      window.kanbanos.requestSourceSettingsAttachment?.(sourceServerId) ??
      Promise.reject(new Error("Source settings attachment bridge unavailable")),
    cancelPendingRemoteConnection: (requestId) =>
      window.kanbanos.cancelPendingRemoteConnection?.(requestId) ?? Promise.resolve(),
    bindRemoteWorkspaceSessionContext: async (context) => {
      if (!window.kanbanos.bindRemoteWorkspaceSessionContext) {
        throw new Error("Desktop bindRemoteWorkspaceSessionContext bridge unavailable");
      }
      // preload 返回结构化结果，在页面一侧还原错误才能保留 code/retryable。
      return unwrapRemoteWorkspaceBindResult(
        await window.kanbanos.bindRemoteWorkspaceSessionContext(context),
      );
    },
    startWebRemoteControl: (context) => window.kanbanos.startWebRemoteControl(context),
    stopWebRemoteControl: () => window.kanbanos.stopWebRemoteControl(),
    getWebRemoteControlStatus: () => window.kanbanos.getWebRemoteControlStatus(),
    onWebRemoteControlStatusChanged: (handler) =>
      window.kanbanos.onWebRemoteControlStatusChanged?.(handler) ?? (() => {}),
    disposeRemoteSession: (sessionId) => window.kanbanos.disposeRemoteSession(sessionId),
    isDockerAvailable: () => window.kanbanos.isDockerAvailable(),
    listWSLDistros: () => window.kanbanos.listWSLDistros(),
    listDockerContainers: () => window.kanbanos.listDockerContainers(),
    listSSHConfigAliases: () => window.kanbanos.listSSHConfigAliases(),
    loadMcpFromUserDirectory: (payload) => window.kanbanos.loadMcpFromUserDirectory(payload),
    saveMcpToUserDirectory: (payload) => window.kanbanos.saveMcpToUserDirectory(payload),
    migrateLegacyCommonMcp: (payload) => window.kanbanos.migrateLegacyCommonMcp(payload),
    openExternal: (url) => window.kanbanos.openExternal(url),
    openFeedback: () => window.kanbanos.executeDesktopCommand(DesktopCommandIds.OpenFeedback),
    openCommunity: () => window.kanbanos.executeDesktopCommand(DesktopCommandIds.OpenCommunity),
    canOpenCommunity: (locale) => window.kanbanos.canOpenCommunity(locale),
    openInFileManager: (path) => window.kanbanos.openInFileManager(path),
    openExternalFile: (path) => window.kanbanos.openExternalFile(path),
    getTailscaleStatus: () =>
      window.kanbanos.getTailscaleStatus?.() ?? Promise.resolve({ status: "unsupported" as const }),
    openCuaPermissionOnboarding: window.kanbanos.openCuaPermissionOnboarding
      ? (permissionOptions) =>
          window.kanbanos.openCuaPermissionOnboarding?.(permissionOptions) ??
          Promise.resolve({ success: false, error: "not_supported" })
      : undefined,
    prepareCuaHelperPermissionDrag: window.kanbanos.prepareCuaHelperPermissionDrag
      ? () =>
          window.kanbanos.prepareCuaHelperPermissionDrag?.() ??
          Promise.resolve({ success: false, error: "not_supported" })
      : undefined,
    startCuaHelperPermissionDrag: window.kanbanos.startCuaHelperPermissionDrag
      ? () => window.kanbanos.startCuaHelperPermissionDrag?.()
      : undefined,
    notifyWebRemoteControlAuthStateChanged: (change) =>
      window.kanbanos.notifyWebRemoteControlAuthStateChanged(change),
    registerOAuthState: (payload) => window.kanbanos.registerOAuthState(payload),
    onOAuthCallback: (callback) => window.kanbanos.onOAuthCallback(callback),
    onPaymentCallback: (callback) => window.kanbanos.onPaymentCallback(callback),
    onShareImport: (callback) => window.kanbanos.onShareImport?.(callback) ?? (() => {}),
    notifyRendererReady: () => window.kanbanos.notifyRendererReady(),
    syncTelemetryContext: (context) => window.kanbanos.syncTelemetryContext(context),
    reportTelemetryEvent: (payload) => window.kanbanos.reportTelemetryEvent(payload),
    reportArmsCustomEvent: (payload) => {
      recordArmsCustomEventForE2E(payload);
      return window.kanbanos.reportArmsCustomEvent(payload);
    },
    getRendererActionTraceConfig: window.kanbanos.getRendererActionTraceConfig
      ? () => window.kanbanos.getRendererActionTraceConfig!()
      : undefined,
    onRendererActionTraceConfigChanged: window.kanbanos.onRendererActionTraceConfigChanged
      ? (callback) => window.kanbanos.onRendererActionTraceConfigChanged!(callback)
      : undefined,
    reportLocalTtftBatch: (batch) => window.kanbanos.reportLocalTtftBatch(batch),
    reportRendererActionTraceBatch: window.kanbanos.reportRendererActionTraceBatch
      ? (batch) => window.kanbanos.reportRendererActionTraceBatch!(batch)
      : undefined,
    reportRendererHeapSample: window.kanbanos.reportRendererHeapSample
      ? (sample) => window.kanbanos.reportRendererHeapSample!(sample)
      : undefined,
    showTaskNotification: (payload) => window.kanbanos.showTaskNotification(payload),
    // 扩展的系统通知（§18.1 H8）：只有桌面实现；Web 与手机远控没有这两个方法，Renderer 按 unsupported 处理。
    showExtensionNotification: (payload) => window.kanbanos.showExtensionNotification(payload),
    onExtensionNotificationClick: (handler) =>
      window.kanbanos.onExtensionNotificationClick(handler),
    syncWindowTabs: (paths) => window.kanbanos.syncWindowTabs(paths),
    syncWebRemoteControlWorkspaces: (workspaces) =>
      window.kanbanos.syncWebRemoteControlWorkspaces?.(workspaces),
    onWebRemoteControlReconnectWorkspace: (handler) =>
      window.kanbanos.onWebRemoteControlReconnectWorkspace?.(handler) ?? (() => {}),
    onWebRemoteControlRendererAction: (handler) =>
      window.kanbanos.onWebRemoteControlRendererAction?.(handler) ?? (() => {}),
    syncWindowUnreadCount: (count) => window.kanbanos.syncWindowUnreadCount(count),
    syncActiveTaskSession: (sessionId) => window.kanbanos.syncActiveTaskSession(sessionId),
    syncAppSettings: (patch) => window.kanbanos.syncAppSettings?.(patch),
    // 桥缺失（旧 preload 升级窗口）时按 supported 兜底，与 Windows 现状一致，设置开关可用。
    getCloseToTrayCapability: () =>
      window.kanbanos.getCloseToTrayCapability?.() ??
      Promise.resolve({ supported: true, gnomeLikeWithoutTray: false }),
    setShortcutRecordingActive: (active) => window.kanbanos.setShortcutRecordingActive?.(active),
    onFocusTab: (handler) => window.kanbanos.onFocusTab(handler),
    onNewTab: (handler) => window.kanbanos.onNewTab(handler),
    onCloseActiveContextRequest: (handler) =>
      window.kanbanos.onCloseActiveContextRequest?.(handler) ?? (() => {}),
    onOpenBrowserUrl: (handler) => window.kanbanos.onOpenBrowserUrl?.(handler) ?? (() => {}),
    onEmbeddedBrowserPermissionPrompt: (handler) =>
      window.kanbanos.onEmbeddedBrowserPermissionPrompt?.(handler) ?? (() => {}),
    resolveEmbeddedBrowserPermissionPrompt: (request) =>
      window.kanbanos.resolveEmbeddedBrowserPermissionPrompt?.(request),
    substrateCredentials: window.kanbanos.substrateCredentials,
    getEmbeddedBrowserSitePermissions: () =>
      window.kanbanos.getEmbeddedBrowserSitePermissions?.() ?? Promise.resolve({}),
    setEmbeddedBrowserSitePermission: (request) =>
      window.kanbanos.setEmbeddedBrowserSitePermission?.(request) ?? Promise.resolve({}),
    clearEmbeddedBrowserSitePermissions: () =>
      window.kanbanos.clearEmbeddedBrowserSitePermissions?.() ?? Promise.resolve({}),
    resetEmbeddedBrowserSitePermission: (request) =>
      window.kanbanos.resetEmbeddedBrowserSitePermission?.(request) ?? Promise.resolve({}),
    onBrowserViewScreenshotSurfacePrepare: (handler) =>
      window.kanbanos.onBrowserViewScreenshotSurfacePrepare?.(handler) ?? (() => {}),
    onBrowserViewScreenshotSurfaceRelease: (handler) =>
      window.kanbanos.onBrowserViewScreenshotSurfaceRelease?.(handler) ?? (() => {}),
    browserViewScreenshotSurfaceReady: (payload) =>
      window.kanbanos.browserViewScreenshotSurfaceReady?.(payload),
    ...desktopBrowserPlatformBridge,
    onNewTask: (handler) => window.kanbanos.onNewTask(handler),
    onOpenWorkspace: (handler) => {
      // 开发态或升级后的旧窗口可能仍运行未暴露 onOpenWorkspace 的 preload，
      // renderer 直接调用会在启动时崩溃。这里和 activateOrSetWorkspace 一样做兼容兜底，
      // 缺少该 bridge 时只禁用原生菜单回调，不影响应用继续打开。
      return window.kanbanos.onOpenWorkspace?.(handler) ?? (() => {});
    },
    onOpenWorkspacePath: (handler) => window.kanbanos.onOpenWorkspacePath?.(handler) ?? (() => {}),
    onOpenAttachmentPaths: (handler) =>
      window.kanbanos.onOpenAttachmentPaths?.(handler) ?? (() => {}),
    onOpenFeedbackDialog: (handler) =>
      window.kanbanos.onOpenFeedbackDialog?.(handler) ?? (() => {}),
    onOpenTicketsPanel: (handler) => window.kanbanos.onOpenTicketsPanel?.(handler) ?? (() => {}),
    onWindowFullscreenChanged: (handler) => window.kanbanos.onWindowFullscreenChanged(handler),
    getDesktopWindowChromeState: window.kanbanos.getDesktopWindowChromeState
      ? () => window.kanbanos.getDesktopWindowChromeState!()
      : undefined,
    onDesktopWindowChromeStateChanged: window.kanbanos.onDesktopWindowChromeStateChanged
      ? (handler) => window.kanbanos.onDesktopWindowChromeStateChanged!(handler)
      : undefined,
    getWindowControlsOverlayMetrics: () =>
      window.kanbanos.getWindowControlsOverlayMetrics?.() ?? null,
    onWindowControlsOverlayChanged: (handler) =>
      window.kanbanos.onWindowControlsOverlayChanged?.(handler) ?? (() => {}),
    getDesktopZoomLevel: () =>
      window.kanbanos.getDesktopZoomLevel?.() ?? Promise.resolve({ zoomLevel: 0 }),
    onDesktopZoomLevelChanged: (handler) =>
      window.kanbanos.onDesktopZoomLevelChanged?.(handler) ?? (() => {}),
    onTaskNotificationClick: (handler) => window.kanbanos.onTaskNotificationClick(handler),
    exportLogs: () => window.kanbanos.exportLogs(),
    captureWindowScreenshot: () =>
      window.kanbanos.captureWindowScreenshot?.() ?? Promise.resolve(null),
    onUpdateReady: (callback) => window.kanbanos.onUpdateReady(callback),
    onUpdateCheckResult: (callback) => window.kanbanos.onUpdateCheckResult(callback),
    onUpdateStateChanged: (callback) =>
      window.kanbanos.onUpdateStateChanged?.(callback) ?? (() => {}),
    getUpdateState: () =>
      window.kanbanos.getUpdateState?.() ?? Promise.resolve({ kind: "idle", enabled: true }),
    downloadUpdate: () => window.kanbanos.downloadUpdate?.() ?? Promise.resolve(),
    cancelUpdateDownload: () => window.kanbanos.cancelUpdateDownload?.() ?? Promise.resolve(),
    openUpdateStatusWindow: () => window.kanbanos.openUpdateStatusWindow?.() ?? Promise.resolve(),
    getAutoUpdatePreferences: () =>
      window.kanbanos.getAutoUpdatePreferences?.() ??
      Promise.resolve({ autoDownloadAndInstallUpdates: false }),
    setAutoDownloadAndInstallUpdates: (enabled) =>
      window.kanbanos.setAutoDownloadAndInstallUpdates?.(enabled) ?? Promise.resolve(),
    getDesktopSessionActivity: () =>
      window.kanbanos.getDesktopSessionActivity?.() ??
      Promise.resolve({ runningAgentSessionCount: 0 }),
    getKanbanOSStdioTapDevState: () =>
      window.kanbanos.getKanbanOSStdioTapDevState?.() ??
      Promise.resolve({ enabled: false, visible: false, logDir: "", statePath: "" }),
    executePreinstalledToolsCommand: (command) =>
      window.kanbanos.executePreinstalledToolsCommand!(command),
    getPreinstalledToolsState: () => window.kanbanos.getPreinstalledToolsState!(),
    onPreinstalledToolsState: (callback) =>
      window.kanbanos.onPreinstalledToolsState?.(callback) ?? (() => {}),
    onSettingsChanged: (callback) => window.kanbanos.onSettingsChanged?.(callback) ?? (() => {}),
    onApplicationLocaleChanged: (callback) =>
      window.kanbanos.onApplicationLocaleChanged?.(callback) ?? (() => {}),
    onPostUpdateReleaseNotes: (callback) => window.kanbanos.onPostUpdateReleaseNotes(callback),
    acknowledgePostUpdateReleaseNotes: (version) =>
      window.kanbanos.acknowledgePostUpdateReleaseNotes(version),
    skipUpdateVersion: (version) =>
      window.kanbanos.skipUpdateVersion?.(version) ?? Promise.resolve(),
    quitAndInstallUpdate: () => window.kanbanos.quitAndInstallUpdate(),
    getInstalledEditors: (filePath) => window.kanbanos.getInstalledEditors(filePath),
    getFileApplications: (target) => window.kanbanos.getFileApplications(target),
    openFileWithApplication: (applicationId, target) =>
      window.kanbanos.openFileWithApplication(applicationId, target),
    getApplicationIcon: (bundleId) =>
      window.kanbanos.getApplicationIcon?.(bundleId) ?? Promise.resolve(null),
    openInEditor: (editorId, path, editorOptions) =>
      window.kanbanos.openInEditor(editorId, path, editorOptions),
    executeDesktopCommand: (command) => window.kanbanos.executeDesktopCommand(command),
    setApplicationLocale: (locale) => window.kanbanos.setApplicationLocale(locale),
    setReplyLanguage: (language) => window.kanbanos.setReplyLanguage(language),
    getSystemLocale: () =>
      window.kanbanos.getSystemLocale?.() ??
      Promise.resolve(resolveLocaleFromLanguageTag(navigator.language)),
    getSystemLanguageTag: () =>
      window.kanbanos.getSystemLanguageTag?.() ?? Promise.resolve(navigator.language || null),
    setTitleBarTheme: (theme) => window.kanbanos.setTitleBarTheme(theme),
    getDeviceId: () =>
      (window as Window & { __KANBANOS_DEVICE_ID__?: string }).__KANBANOS_DEVICE_ID__ ?? "",
  };
}
