import { isAndroidNativeHost, useAndroidConnectionStore } from '@/fgaa/androidConnection';
import { InspectorHeader } from './app/InspectorHeader';
import { BuiltinSkinDecor } from './skins/BuiltinSkinDecor';
import { useState, useEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Maximize2,
  X,
  Monitor,
  Play,
  Pause,
  RefreshCw,
  Download,
  Copy,
  Unplug,
  MousePointerClick,
} from 'lucide-react';
import clsx from 'clsx';
import { maaService } from '@/services/maaService';
import { useAppStore } from '@/stores/appStore';
import { isWin32ChildSession } from '@/stores/helpers';
import { ContextMenu, useContextMenu, type MenuItem } from './ContextMenu';
import { getFrameInterval } from './FrameRateSelector';
import { loggers } from '@/utils/logger';
import { useIsMobile } from '@/hooks/useIsMobile';
import { RuntimeHighlights } from '@/fgaa/RuntimeHighlights';
import { useObjectUrl } from '@/hooks/useObjectUrl';
import { useScreenshotStream } from '@/hooks/useScreenshotStream';

const log = loggers.ui;

// 超时
const withTimeout = <T,>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

const MAX_CONSECUTIVE_FAILURES = 20;
const API_TIMEOUT = 30000;

export function handleScreenshotModalKeyDown(
  e: Pick<KeyboardEvent, 'key' | 'preventDefault' | 'stopPropagation'>,
  onCloseModal?: () => void,
): boolean {
  if (e.key !== 'Escape') return false;
  e.preventDefault();
  e.stopPropagation();
  onCloseModal?.();
  return true;
}

export function ScreenshotPanel({
  modalMode = false,
  modalOpen = false,
  onCloseModal,
}: {
  modalMode?: boolean;
  modalOpen?: boolean;
  onCloseModal?: () => void;
} = {}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const state = useAppStore();
  const {
    activeInstanceId: selectedInstanceId,
    instanceConnectionStatus,
    instanceResourceLoaded,
    sidePanelExpanded,
    instanceScreenshotStreaming,
    setInstanceScreenshotStreaming,
    screenshotPanelExpanded,
    setScreenshotPanelExpanded,
    screenshotFrameRate,
  } = state;
  const ownerId = useAndroidConnectionStore(s => s.ownerId);
  const activeInstanceId = '__FGAA_ANDROID__' in window && ownerId && useAppStore.getState().instances.some(item => item.id === ownerId) ? ownerId : selectedInstanceId;

  // 在移动端弹窗模式下，仅在弹窗打开时可见并拉取实时截图；普通面板保持原有逻辑
  const isPanelVisible = modalMode
    ? modalOpen
    : '__FGAA_ANDROID__' in window || isMobile || sidePanelExpanded;
  const effectiveExpanded = modalMode ? modalOpen : screenshotPanelExpanded;

  const [screenshot, setScreenshot] = useState<Blob | null>(null);
  const screenshotUrl = useObjectUrl(screenshot);
  const [imageSize, setImageSize] = useState({ width: 0, height: 0 });
  const [captureFailed, setCaptureFailed] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const { state: menuState, show: showMenu, hide: hideMenu } = useContextMenu();
  const fullscreenImgRef = useRef<HTMLImageElement>(null);

  const connectionVersion = useRef(0);
  const instanceId = activeInstanceId || '';

  const connectionStatus = instanceConnectionStatus[instanceId];
  const connected = connectionStatus === 'Connected';

  // 从 store 获取当前实例的截图流状态
  const isStreaming = instanceId ? (instanceScreenshotStreaming[instanceId] ?? false) : false;

  // 更新截图流状态
  const setIsStreaming = useCallback(
    (streaming: boolean) => {
      if (instanceId) {
        setInstanceScreenshotStreaming(instanceId, streaming);
      }
    },
    [instanceId, setInstanceScreenshotStreaming],
  );

  // 获取最新缓存截图（后端截图循环负责更新缓存，前端无需主动触发 postScreencap）
  const captureFrame = useCallback(async (): Promise<Blob | null> => {
    if (!instanceId || !connected) return null;
    const version = connectionVersion.current;
    try {
      const imageData = await withTimeout(maaService.getCachedImage(instanceId), API_TIMEOUT);
      return version === connectionVersion.current ? imageData : null;
    } catch (err) {
      if (version !== connectionVersion.current) return null;
      log.warn('获取截图失败:', err);
      throw err;
    }
  }, [instanceId, connected]);

  // 全屏模式切换
  const toggleFullscreen = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    setIsFullscreen(!isFullscreen);
  };

  // ESC 键退出全屏
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isFullscreen) {
        setIsFullscreen(false);
      }
    };

    if (isFullscreen) {
      document.addEventListener('keydown', handleKeyDown);
    }

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isFullscreen]);

  const displayFrame = useCallback((frame: Blob) => {
    setScreenshot(frame);
    setCaptureFailed(false);
  }, []);

  const handleFrameError = useCallback(
    (error: unknown, failures: number) => {
      log.warn(`截图失败 (${failures}/${MAX_CONSECUTIVE_FAILURES}):`, error);
      if (failures >= MAX_CONSECUTIVE_FAILURES) {
        setCaptureFailed(true);
        setIsStreaming(false);
      }
    },
    [setIsStreaming],
  );

  useScreenshotStream(
    instanceId,
    connected && isStreaming && effectiveExpanded && isPanelVisible,
    getFrameInterval(screenshotFrameRate),
    captureFrame,
    displayFrame,
    handleFrameError,
  );

  const toggleStreaming = useCallback(
    (e?: React.MouseEvent) => {
      e?.stopPropagation();
      if (!instanceId || !connected) return;
      if (!isStreaming) {
        if (!screenshotPanelExpanded) setScreenshotPanelExpanded(true);
        setCaptureFailed(false);
      }
      setIsStreaming(!isStreaming);
    },
    [
      instanceId,
      connected,
      isStreaming,
      screenshotPanelExpanded,
      setScreenshotPanelExpanded,
      setIsStreaming,
    ],
  );

  useEffect(() => {
    setScreenshot(null);
    setCaptureFailed(false);
    return () => {
      connectionVersion.current++;
    };
  }, [instanceId, connected]);

  const isResourceLoaded = instanceResourceLoaded[instanceId];
  const childSession = isWin32ChildSession(state, instanceId);
  const keepExpanded = childSession || isAndroidNativeHost();
  // 子桌面与 Android 原生/独立屏需要通过截图查看画面，保留用户当前的展开状态。
  useEffect(() => {
    if (connected && isResourceLoaded && !keepExpanded) {
      setScreenshotPanelExpanded(false);
    }
  }, [connected, isResourceLoaded, keepExpanded, setScreenshotPanelExpanded]);

  // Opening the panel or reconnecting resumes it; switching tabs preserves
  // an explicit pause on the destination instance.
  const previousInstance = useRef(instanceId);
  useEffect(() => {
    const switched = previousInstance.current !== instanceId;
    previousInstance.current = instanceId;
    const saved = useAppStore.getState().instanceScreenshotStreaming[instanceId];
    const resume =
      connected && effectiveExpanded && isPanelVisible && (modalMode || !switched || saved !== false);
    setIsStreaming(resume);
    if (resume) setCaptureFailed(false);
  }, [instanceId, connected, effectiveExpanded, isPanelVisible, modalMode, setIsStreaming]);

  // 保存截图
  const saveScreenshot = useCallback(async () => {
    if (!screenshot) return;

    // 显示用的 URL 会在下一帧撤销，菜单点击时可能已失效，所以单独创建
    const url = URL.createObjectURL(screenshot);
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = `screenshot_${Date.now()}.png`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch (err) {
      log.warn('保存截图失败:', err);
    } finally {
      // WebView 可能在 click 返回后才读取下载 URL
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }, [screenshot]);

  // 复制截图到剪贴板
  const copyScreenshot = useCallback(async () => {
    if (!screenshot) return;

    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': screenshot })]);
    } catch (err) {
      log.warn('复制截图失败:', err);
    }
  }, [screenshot]);

  // 强制刷新截图
  const forceRefresh = useCallback(async () => {
    if (!instanceId) return;

    try {
      const imageData = await captureFrame();
      if (imageData) {
        setScreenshot(imageData);
        setCaptureFailed(false);
      }
    } catch (err) {
      log.warn('强制刷新失败:', err);
    }
  }, [instanceId, captureFrame]);

  // 断开连接（销毁实例）
  const disconnect = useCallback(async () => {
    if (!instanceId) return;

    try {
      await maaService.destroyInstance(instanceId);
      useAppStore.getState().setInstanceConnectionStatus(instanceId, 'Disconnected');
      useAppStore.getState().setInstanceResourceLoaded(instanceId, false);
      setScreenshot(null);
      setIsStreaming(false);
    } catch (err) {
      log.warn('断开连接失败:', err);
    }
  }, [instanceId, setIsStreaming]);

  // 全屏模态框中点击图片 → 向设备发送点击
  const handleFullscreenClick = useCallback(
    (e: React.MouseEvent<HTMLImageElement>) => {
      if (!instanceId || connectionStatus !== 'Connected') return;

      const img = fullscreenImgRef.current;
      if (!img) return;

      const rect = img.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;

      const clickX = e.clientX - rect.left;
      const clickY = e.clientY - rect.top;

      const naturalW = img.naturalWidth;
      const naturalH = img.naturalHeight;
      if (naturalW === 0 || naturalH === 0) return;

      const x = Math.round((clickX / rect.width) * naturalW);
      const y = Math.round((clickY / rect.height) * naturalH);

      maaService.postClick(instanceId, x, y).catch((err) => {
        log.warn('点击失败:', err);
      });
    },
    [instanceId, connectionStatus],
  );

  // 右键菜单处理
  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();

      const isConnected = connectionStatus === 'Connected';

      const menuItems: MenuItem[] = [
        {
          id: 'stream',
          label: isStreaming ? t('contextMenu.stopStream') : t('contextMenu.startStream'),
          icon: isStreaming ? Pause : Play,
          disabled: !instanceId || !isConnected,
          onClick: () => toggleStreaming(),
        },
        {
          id: 'refresh',
          label: t('contextMenu.forceRefresh'),
          icon: RefreshCw,
          disabled: !instanceId || !isConnected,
          onClick: forceRefresh,
        },
        { id: 'divider-1', label: '', divider: true },
        {
          id: 'fullscreen',
          label: t('contextMenu.fullscreen'),
          icon: Maximize2,
          disabled: !screenshotUrl,
          onClick: () => setIsFullscreen(true),
        },
        { id: 'divider-2', label: '', divider: true },
        {
          id: 'save',
          label: t('contextMenu.saveScreenshot'),
          icon: Download,
          disabled: !screenshotUrl,
          onClick: saveScreenshot,
        },
        {
          id: 'copy',
          label: t('contextMenu.copyScreenshot'),
          icon: Copy,
          disabled: !screenshotUrl,
          onClick: copyScreenshot,
        },
        { id: 'divider-3', label: '', divider: true },
        {
          id: 'disconnect',
          label: t('contextMenu.disconnect'),
          icon: Unplug,
          disabled: !isConnected,
          danger: true,
          onClick: disconnect,
        },
      ];

      showMenu(e, menuItems);
    },
    [
      t,
      instanceId,
      connectionStatus,
      isStreaming,
      screenshotUrl,
      toggleStreaming,
      forceRefresh,
      saveScreenshot,
      copyScreenshot,
      disconnect,
      showMenu,
    ],
  );

  // ESC 关闭弹窗（必须 preventDefault，避免 Android MainActivity 误判为未消费返回键而退出应用）
  useEffect(() => {
    if (!modalMode || !modalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      handleScreenshotModalKeyDown(e, onCloseModal);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [modalMode, modalOpen, onCloseModal]);

  if (modalMode) {
    if (!modalOpen) return null;
    return (
      <div
        id="fgaa-mobile-screenshot-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('screenshot.title')}
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 backdrop-blur-sm"
        onClick={() => onCloseModal?.()}
      >
        <div
          className="mxu-overlay-surface flex max-h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-bg-secondary shadow-2xl"
          onClick={(e) => e.stopPropagation()}
          onContextMenu={handleContextMenu}
        >
          <div className="flex items-center justify-between border-b border-border px-4 py-3">
            <div className="flex items-center gap-2">
              <Monitor className="h-4 w-4 text-accent" />
              <span className="text-sm font-semibold text-text-primary">
                {t('screenshot.title')}
              </span>
              {isStreaming && (
                <span className="inline-flex items-center gap-1 rounded bg-success px-1.5 py-0.5 text-[11px] font-medium text-on-accent">
                  <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" />
                  LIVE
                </span>
              )}
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={toggleStreaming}
                disabled={!instanceId || !connected}
                className="rounded-lg p-2 text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-40"
                title={isStreaming ? t('screenshot.stopStream') : t('screenshot.startStream')}
              >
                {isStreaming ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
              </button>
              <button
                type="button"
                onClick={() => void forceRefresh()}
                disabled={!instanceId || !connected}
                className="rounded-lg p-2 text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-40"
                title={t('contextMenu.forceRefresh')}
              >
                <RefreshCw className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => onCloseModal?.()}
                className="rounded-lg p-2 text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                aria-label={t('fgaa:connectionBar.closeScreenshot')}
              >
                <X className="h-5 w-5" />
              </button>
            </div>
          </div>
          <div className="flex flex-1 flex-col items-center justify-center overflow-auto bg-bg-primary p-3">
            {screenshotUrl ? (
              <>
                <div className="relative max-w-full">
                  <img
                    ref={fullscreenImgRef}
                    src={screenshotUrl}
                    alt="Screenshot"
                    onLoad={(event) =>
                      setImageSize({
                        width: event.currentTarget.naturalWidth,
                        height: event.currentTarget.naturalHeight,
                      })
                    }
                    onClick={handleFullscreenClick}
                    className="max-h-[68dvh] max-w-full cursor-crosshair rounded-lg object-contain"
                  />
                  {isStreaming && <RuntimeHighlights instanceId={instanceId} {...imageSize} />}
                </div>
                {connected && (
                  <div className="mt-2 flex items-center gap-1 text-xs text-text-muted">
                    <MousePointerClick className="h-3.5 w-3.5" />
                    <span>{t('screenshot.clickHint')}</span>
                  </div>
                )}
              </>
            ) : (
              <div className="flex aspect-video w-full flex-col items-center justify-center gap-2 rounded-lg bg-bg-tertiary text-text-muted">
                <Monitor className="h-10 w-10 opacity-30" />
                {captureFailed ? (
                  <span className="text-xs text-error">{t('screenshot.streamFailed')}</span>
                ) : (
                  <>
                    <span className="text-xs">{t('screenshot.noScreenshot')}</span>
                    <span className="text-xs text-text-muted">{t('screenshot.connectFirst')}</span>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
        {menuState.isOpen && (
          <ContextMenu items={menuState.items} position={menuState.position} onClose={hideMenu} />
        )}
      </div>
    );
  }

  return (
    <div
      data-skin-slot="screenshot"
      className="bg-bg-secondary rounded-lg border border-border overflow-hidden"
    >
      <InspectorHeader
        title={
          <>
            <Monitor aria-hidden="true" />
            {t('screenshot.title')}
          </>
        }
        actions={
          <>
            {' '}
            {/* 流模式开关按钮 */}
            <button
              onClick={(e) => {
                e.stopPropagation();
                toggleStreaming();
              }}
              disabled={!instanceId || !connected}
              className={clsx(
                'p-1 rounded-md transition-colors',
                !instanceId || !connected
                  ? 'text-text-muted cursor-not-allowed'
                  : isStreaming
                    ? 'text-success hover:bg-bg-tertiary'
                    : 'text-text-secondary hover:bg-bg-tertiary hover:text-text-primary',
              )}
              title={isStreaming ? t('screenshot.stopStream') : t('screenshot.startStream')}
            >
              {isStreaming ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            </button>
            {/* 全屏按钮 */}
            <button
              onClick={(e) => {
                e.stopPropagation();
                toggleFullscreen();
              }}
              disabled={!screenshotUrl}
              className={clsx(
                'p-1 rounded-md transition-colors',
                !screenshotUrl
                  ? 'text-text-muted cursor-not-allowed'
                  : 'text-text-secondary hover:bg-bg-tertiary hover:text-text-primary',
              )}
              title={t('screenshot.fullscreen')}
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          </>
        }
        label={t('screenshot.title')}
        controls="screenshot-content"
        expanded={screenshotPanelExpanded}
        onToggle={() => setScreenshotPanelExpanded(!screenshotPanelExpanded)}
      />

      {/* 可折叠内容 - 使用 grid 动画实现平滑展开/折叠 */}
      <div
        className="grid transition-[grid-template-rows] duration-150 ease-out"
        id="screenshot-content"
        inert={!screenshotPanelExpanded}
        style={{ gridTemplateRows: screenshotPanelExpanded ? '1fr' : '0fr' }}
      >
        <div className="overflow-hidden min-h-0">
          {/* 分隔线放在 overflow-hidden 内部，避免展开瞬间闪烁 */}
          <div className="border-t border-border" />
          <div className="p-3">
            {/* 截图区域 */}
            <div
              data-skin-slot="screenshot-screen"
              className="aspect-video bg-bg-tertiary rounded-md flex items-center justify-center overflow-hidden relative"
              onContextMenu={handleContextMenu}
            >
              {screenshotUrl ? (
                <>
                  <img
                    src={screenshotUrl}
                    alt="Screenshot"
                    onLoad={event => setImageSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
                    className="w-full h-full object-contain rounded-md"
                  />
                  {isStreaming && <RuntimeHighlights instanceId={instanceId} {...imageSize} />}
                  {/* 流模式指示器 */}
                  {isStreaming && (
                    <div className="absolute top-2 right-2 flex items-center gap-1 px-1.5 py-0.5 bg-success rounded text-on-accent text-xs">
                      <span className="w-1.5 h-1.5 bg-current rounded-full animate-pulse" />
                      LIVE
                    </div>
                  )}
                </>
              ) : (
                <div className="flex flex-col items-center gap-2 text-text-muted">
                  <BuiltinSkinDecor slot="screenshot" />
                  <Monitor className="w-10 h-10 opacity-30" />
                  {captureFailed ? (
                    <span className="text-xs text-error">{t('screenshot.streamFailed')}</span>
                  ) : (
                    <>
                      <span className="text-xs">{t('screenshot.noScreenshot')}</span>
                      <span className="text-xs text-text-muted">
                        {t('screenshot.connectFirst')}
                      </span>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 全屏模态框 */}
      {isFullscreen && screenshotUrl && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-8"
          onClick={toggleFullscreen}
        >
          {/* 卡片容器 */}
          <div
            className="mxu-overlay-surface relative bg-bg-secondary rounded-xl border border-border shadow-2xl max-w-[90vw] max-h-[90vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
            onContextMenu={handleContextMenu}
          >
            {/* 卡片标题栏 */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-bg-tertiary/50">
              <div className="flex items-center gap-2">
                <Monitor className="w-4 h-4 text-text-secondary" />
                <span className="text-sm font-medium text-text-primary">
                  {t('screenshot.title')}
                </span>
                {/* 流模式指示器 */}
                {isStreaming && (
                  <div className="flex items-center gap-1 px-2 py-0.5 bg-success rounded text-on-accent text-xs ml-2">
                    <span className="w-1.5 h-1.5 bg-current rounded-full animate-pulse" />
                    LIVE
                  </div>
                )}
              </div>
              <button
                onClick={toggleFullscreen}
                className="p-1.5 rounded-md hover:bg-bg-hover text-text-secondary hover:text-text-primary transition-colors"
                title={t('screenshot.exitFullscreen')}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* 图片内容区 */}
            <div className="p-4 pb-2 bg-bg-primary flex flex-col items-center justify-center overflow-auto">
              <div className="relative max-w-full">
              <img
                ref={fullscreenImgRef}
                src={screenshotUrl}
                alt="Screenshot"
                className="max-w-full max-h-[calc(90vh-100px)] object-contain rounded-md cursor-crosshair"
                onClick={handleFullscreenClick}
              />
              {isStreaming && <RuntimeHighlights instanceId={instanceId} {...imageSize} />}
              </div>
              {connectionStatus === 'Connected' && (
                <div className="flex items-center gap-1 mt-2 text-xs text-text-muted select-none">
                  <MousePointerClick className="w-3 h-3" />
                  <span>{t('screenshot.clickHint')}</span>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 右键菜单 */}
      {menuState.isOpen && (
        <ContextMenu items={menuState.items} position={menuState.position} onClose={hideMenu} />
      )}
    </div>
  );
}
