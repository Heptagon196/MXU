import { isAndroidNativeHost, useAndroidConnectionStore } from '@/fgaa/androidConnection';
import { InspectorHeader } from './app/InspectorHeader';
import { BuiltinSkinDecor } from './skins/BuiltinSkinDecor';
import { useState, useEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Maximize2,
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
import { ModalBody, ModalDialog, ModalHeader } from './ui/Modal';
import { getFrameInterval } from './FrameRateSelector';
import { loggers } from '@/utils/logger';
import { useIsMobile } from '@/hooks/useIsMobile';
import { RuntimeHighlights } from '@/fgaa/RuntimeHighlights';
import { useObjectUrl } from '@/hooks/useObjectUrl';
import { useDocumentVisibility } from '@/hooks/useDocumentVisibility';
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
  automationVisible = true,
  onCloseModal,
}: {
  modalMode?: boolean;
  modalOpen?: boolean;
  automationVisible?: boolean;
  onCloseModal?: () => void;
} = {}) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const isDocumentVisible = useDocumentVisibility();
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

  // 面板仅在自动化页激活且文档前台可见时才允许拉取实时截图，避免切页或后台继续轮询
  const isPanelVisible =
    automationVisible &&
    isDocumentVisible &&
    (modalMode ? modalOpen : '__FGAA_ANDROID__' in window || isMobile || sidePanelExpanded);
  const effectiveExpanded = modalMode ? modalOpen : screenshotPanelExpanded;

  const [screenshot, setScreenshot] = useState<Blob | null>(null);
  const screenshotUrl = useObjectUrl(screenshot);
  const [imageSize, setImageSize] = useState({ width: 0, height: 0 });
  const [captureFailed, setCaptureFailed] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const { state: menuState, show: showMenu, hide: hideMenu } = useContextMenu();
  const fullscreenImgRef = useRef<HTMLImageElement>(null);

  const connectionVersion = useRef(0);
  const userPausedByInstanceRef = useRef<Record<string, boolean>>({});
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
    setIsFullscreen((prev) => !prev);
  };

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
      const nextStreaming = !isStreaming;
      userPausedByInstanceRef.current[instanceId] = !nextStreaming;
      if (nextStreaming) {
        if (!screenshotPanelExpanded) setScreenshotPanelExpanded(true);
        setCaptureFailed(false);
      }
      setIsStreaming(nextStreaming);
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
    if (!connected && instanceId) {
      delete userPausedByInstanceRef.current[instanceId];
    }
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

  // Opening the panel or reconnecting resumes it; switching tabs or visibility changes
  // preserve an explicit user pause on the instance.
  const previousInstance = useRef(instanceId);
  useEffect(() => {
    const switched = previousInstance.current !== instanceId;
    previousInstance.current = instanceId;
    const saved = useAppStore.getState().instanceScreenshotStreaming[instanceId];
    const userPaused = Boolean(instanceId && userPausedByInstanceRef.current[instanceId]);
    const resume =
      connected &&
      effectiveExpanded &&
      isPanelVisible &&
      (modalMode || (!userPaused && (!switched || saved !== false)));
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

  if (modalMode) {
    return (
      <>
        <ModalDialog
          open={modalOpen}
          onClose={() => onCloseModal?.()}
          closeOnBackdrop={!menuState.isOpen}
          onEscape={() => {
            if (menuState.isOpen) {
              hideMenu();
              return;
            }
            onCloseModal?.();
          }}
          id="fgaa-mobile-screenshot-modal"
          ariaLabel={t('screenshot.title')}
          zIndexClass="z-50"
          mobileVariant="sheet"
          backdropClassName="bg-black/60"
          panelClassName="max-w-2xl"
          onPanelContextMenu={handleContextMenu}
        >
          <ModalHeader
            title={t('screenshot.title')}
            icon={<Monitor className="h-4 w-4" />}
            badge={
              isStreaming ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-success px-2 py-0.5 text-[11px] font-medium text-on-accent">
                  <span className="h-1.5 w-1.5 rounded-full bg-current" />
                  LIVE
                </span>
              ) : undefined
            }
            rightSlot={
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={toggleStreaming}
                  disabled={!instanceId || !connected}
                  aria-label={isStreaming ? t('screenshot.stopStream') : t('screenshot.startStream')}
                  title={isStreaming ? t('screenshot.stopStream') : t('screenshot.startStream')}
                  className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-xl border border-border/80 bg-bg-primary/80 text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40 sm:h-9 sm:min-h-[36px] sm:w-9 sm:min-w-[36px]"
                >
                  {isStreaming ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                </button>
                <button
                  type="button"
                  onClick={() => void forceRefresh()}
                  disabled={!instanceId || !connected}
                  aria-label={t('contextMenu.forceRefresh')}
                  title={t('contextMenu.forceRefresh')}
                  className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-xl border border-border/80 bg-bg-primary/80 text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40 sm:h-9 sm:min-h-[36px] sm:w-9 sm:min-w-[36px]"
                >
                  <RefreshCw className="h-4 w-4" />
                </button>
              </div>
            }
            onClose={() => onCloseModal?.()}
            closeLabel={t('fgaa:connectionBar.closeScreenshot')}
          />
          <ModalBody className="flex flex-col items-center justify-center bg-bg-primary p-3">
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
                    <MousePointerClick className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t('screenshot.clickHint')}</span>
                  </div>
                )}
              </>
            ) : (
              <div className="flex aspect-video w-full flex-col items-center justify-center gap-2 rounded-lg bg-bg-tertiary text-text-muted">
                <Monitor className="h-10 w-10 opacity-30" aria-hidden="true" />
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
          </ModalBody>
        </ModalDialog>
        {menuState.isOpen && (
          <ContextMenu items={menuState.items} position={menuState.position} onClose={hideMenu} />
        )}
      </>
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
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleStreaming();
              }}
              disabled={!instanceId || !connected}
              aria-label={isStreaming ? t('screenshot.stopStream') : t('screenshot.startStream')}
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
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleFullscreen();
              }}
              disabled={!screenshotUrl}
              aria-label={t('screenshot.fullscreen')}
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
                      <span className="w-1.5 h-1.5 bg-current rounded-full" />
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
      <ModalDialog
        open={isFullscreen && Boolean(screenshotUrl)}
        onClose={() => setIsFullscreen(false)}
        closeOnBackdrop={!menuState.isOpen}
        onEscape={() => {
          if (menuState.isOpen) {
            hideMenu();
            return;
          }
          setIsFullscreen(false);
        }}
        ariaLabel={t('screenshot.title')}
        zIndexClass="z-[1500]"
        backdropClassName="p-4 sm:p-8"
        panelClassName="max-w-[90vw] max-h-[90vh]"
        onPanelContextMenu={handleContextMenu}
      >
        <ModalHeader
          title={t('screenshot.title')}
          icon={<Monitor className="h-4 w-4" />}
          badge={
            isStreaming ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-success px-2 py-0.5 text-[11px] font-medium text-on-accent">
                <span className="h-1.5 w-1.5 rounded-full bg-current" />
                LIVE
              </span>
            ) : undefined
          }
          onClose={() => setIsFullscreen(false)}
          closeLabel={t('screenshot.exitFullscreen')}
          closeTitle={t('screenshot.exitFullscreen')}
        />
        <ModalBody className="flex flex-col items-center justify-center bg-bg-primary p-4 pb-2">
          {screenshotUrl && (
            <>
              <div className="relative max-w-full">
                <img
                  ref={fullscreenImgRef}
                  src={screenshotUrl}
                  alt="Screenshot"
                  className="max-h-[calc(90vh-100px)] max-w-full cursor-crosshair rounded-md object-contain"
                  onClick={handleFullscreenClick}
                />
                {isStreaming && <RuntimeHighlights instanceId={instanceId} {...imageSize} />}
              </div>
              {connectionStatus === 'Connected' && (
                <div className="mt-2 flex select-none items-center gap-1 text-xs text-text-muted">
                  <MousePointerClick className="h-3 w-3" aria-hidden="true" />
                  <span>{t('screenshot.clickHint')}</span>
                </div>
              )}
            </>
          )}
        </ModalBody>
      </ModalDialog>

      {/* 右键菜单 */}
      {menuState.isOpen && (
        <ContextMenu items={menuState.items} position={menuState.position} onClose={hideMenu} />
      )}
    </div>
  );
}
