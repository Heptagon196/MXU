import { useState, useCallback, useEffect, useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Loader2, CheckCircle, XCircle } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';
import { getCacheDir, joinPath } from '@/utils/paths';
import { loggers } from '@/utils/logger';

const log = loggers.app;

// 根据架构获取 VC++ 运行库下载地址和文件名
function getVCRedistInfo(architecture: string): { url: string; filename: string } {
  switch (architecture) {
    case 'x86':
      return {
        url: 'https://aka.ms/vs/17/release/vc_redist.x86.exe',
        filename: 'vc_redist.x86.exe',
      };
    case 'aarch64':
      return {
        url: 'https://aka.ms/vs/17/release/vc_redist.arm64.exe',
        filename: 'vc_redist.arm64.exe',
      };
    case 'x86_64':
    default:
      return {
        url: 'https://aka.ms/vs/17/release/vc_redist.x64.exe',
        filename: 'vc_redist.x64.exe',
      };
  }
}

interface DownloadProgress {
  downloaded_size: number;
  total_size: number;
  speed: number;
  progress: number;
  session_id: number;
}

type Status = 'downloading' | 'download_failed' | 'installing' | 'retrying' | 'success' | 'failed';

interface VCRedistModalProps {
  show: boolean;
  onClose: () => void;
}

export function VCRedistModal({ show, onClose }: VCRedistModalProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const [status, setStatus] = useState<Status>('downloading');
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  const currentSessionId = useRef<number | null>(null);
  const hasStarted = useRef(false);

  // 格式化文件大小
  const formatSize = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  };

  // 格式化速度
  const formatSpeed = (bytesPerSecond: number): string => {
    if (bytesPerSecond < 1024) return `${bytesPerSecond.toFixed(0)} B/s`;
    if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
    return `${(bytesPerSecond / 1024 / 1024).toFixed(1)} MB/s`;
  };

  // 自动执行流程
  const runAutoProcess = useCallback(async () => {
    try {
      // 1. 下载
      setStatus('downloading');
      setDownloadProgress(null);
      setError(null);

      // 获取系统架构并选择对应的下载地址
      const architecture = await invoke<string>('get_arch');
      const { url: vcredistUrl, filename: vcredistFilename } = getVCRedistInfo(architecture);
      log.info(`系统架构: ${architecture}, 下载: ${vcredistFilename}`);

      const cacheDir = await getCacheDir();
      const downloadPath = joinPath(cacheDir, vcredistFilename);

      log.info(`开始下载 VC++ 运行库: ${vcredistUrl} -> ${downloadPath}`);

      const sessionId = await invoke<number>('download_file', {
        url: vcredistUrl,
        savePath: downloadPath,
        totalSize: null,
      });

      currentSessionId.current = sessionId;
      log.info('VC++ 运行库下载完成');

      // 2. 运行安装程序并等待
      setStatus('installing');
      log.info(`运行安装程序: ${downloadPath}`);

      const exitCode = await invoke<number>('run_and_wait', { filePath: downloadPath });
      log.info(`安装程序退出，退出码: ${exitCode}`);

      // 3. 重试加载 DLL
      setStatus('retrying');
      log.info('尝试重新加载 MaaFramework...');

      try {
        const version = await invoke<string>('retry_load_maa_library');
        log.info(`MaaFramework 加载成功，版本: ${version}`);
        setStatus('success');
      } catch (retryErr) {
        log.warn('重新加载 MaaFramework 失败:', retryErr);
        setStatus('failed');
        setError(t('vcredist.stillFailed', '安装完成，但加载仍然失败。请重启电脑后再试。'));
      }
    } catch (err) {
      log.error('VC++ 运行库安装流程失败:', err);
      setStatus('download_failed');
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [t]);

  // 监听下载进度
  useEffect(() => {
    if (!show) return;

    let unlisten: (() => void) | null = null;

    const setupListener = async () => {
      unlisten = await listen<DownloadProgress>('download-progress', (event) => {
        if (
          currentSessionId.current !== null &&
          event.payload.session_id !== currentSessionId.current
        ) {
          return;
        }
        if (currentSessionId.current === null && status === 'downloading') {
          currentSessionId.current = event.payload.session_id;
        }
        setDownloadProgress(event.payload);
      });
    };

    setupListener();

    return () => {
      if (unlisten) {
        unlisten();
      }
    };
  }, [show, status]);

  // 弹窗显示时自动开始流程
  useEffect(() => {
    if (show && !hasStarted.current) {
      hasStarted.current = true;
      runAutoProcess();
    }
  }, [show, runAutoProcess]);

  // 重置状态当关闭时
  useEffect(() => {
    if (!show) {
      hasStarted.current = false;
      currentSessionId.current = null;
    }
  }, [show]);

  const isProcessing = status === 'downloading' || status === 'installing' || status === 'retrying';
  const canClose = !isProcessing;
  const showFooter = status === 'download_failed' || status === 'success' || status === 'failed';

  return (
    <ModalDialog
      open={show}
      onClose={onClose}
      ariaLabelledBy={titleId}
      closeOnBackdrop={canClose}
      closeOnEscape={canClose}
      panelClassName="max-w-md"
    >
      <ModalHeader
        titleId={titleId}
        title={t('vcredist.title', '缺少运行库')}
        icon={<AlertTriangle className="h-4 w-4" />}
        iconClassName="bg-warning/15 text-warning"
        onClose={canClose ? onClose : undefined}
        closeLabel={t('common.close')}
      />

      <ModalBody className="space-y-4">
        <div className="text-sm text-text-secondary">
          <p>
            {t(
              'vcredist.description',
              'MaaFramework 需要 Microsoft Visual C++ 运行库才能正常工作。',
            )}
          </p>
        </div>

        {status === 'downloading' && (
          <div role="status" className="space-y-3">
            <div className="flex items-center gap-2 text-sm text-text-primary">
              <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
              <span>{t('vcredist.downloading', '正在下载运行库...')}</span>
            </div>
            {downloadProgress && (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs text-text-muted">
                  <span className="font-mono">
                    {formatSize(downloadProgress.downloaded_size)} /{' '}
                    {formatSize(downloadProgress.total_size)}
                  </span>
                  <span className="font-mono">{formatSpeed(downloadProgress.speed)}</span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-bg-tertiary">
                  <div
                    className="h-full bg-accent transition-all duration-300"
                    style={{ width: `${downloadProgress.progress}%` }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {status === 'download_failed' && error && (
          <div role="alert" className="space-y-3">
            <div className="flex items-center gap-2 rounded-xl border border-error/30 bg-error/10 p-3 text-error">
              <XCircle className="h-5 w-5 shrink-0" aria-hidden="true" />
              <span className="text-sm">{t('vcredist.downloadFailed', '下载失败')}</span>
            </div>
            <p className="break-words text-xs text-text-muted">{error}</p>
          </div>
        )}

        {status === 'installing' && (
          <div role="status" className="flex items-center gap-2 text-sm text-text-primary">
            <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
            <span>
              {t('vcredist.waitingInstall', '正在等待安装完成，请在弹出的安装程序中完成安装...')}
            </span>
          </div>
        )}

        {status === 'retrying' && (
          <div role="status" className="flex items-center gap-2 text-sm text-text-primary">
            <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
            <span>{t('vcredist.retrying', '正在重新加载...')}</span>
          </div>
        )}

        {status === 'success' && (
          <div
            role="status"
            className="flex items-center gap-2 rounded-xl bg-success/10 p-3 text-success"
          >
            <CheckCircle className="h-5 w-5 shrink-0" aria-hidden="true" />
            <span className="text-sm">{t('vcredist.success', '运行库安装成功！')}</span>
          </div>
        )}

        {status === 'failed' && (
          <div role="alert" className="space-y-3">
            <div className="flex items-center gap-2 rounded-xl border border-warning/30 bg-warning/10 p-3 text-warning">
              <AlertTriangle className="h-5 w-5 shrink-0" aria-hidden="true" />
              <span className="text-sm">{error}</span>
            </div>
            <p className="text-xs text-text-muted">
              {t('vcredist.restartHint', '如果问题仍然存在，请重启电脑后再试。')}
            </p>
          </div>
        )}
      </ModalBody>

      {showFooter && (
        <ModalFooter>
          {status === 'download_failed' && (
            <>
              <button
                type="button"
                onClick={onClose}
                className="min-h-[38px] rounded-xl border border-border bg-bg-primary/80 px-4 py-2 text-sm font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
              >
                {t('common.close', '关闭')}
              </button>
              <button
                type="button"
                onClick={() => {
                  hasStarted.current = false;
                  void runAutoProcess();
                }}
                className="accent-action min-h-[38px] rounded-xl px-4 py-2 text-sm font-medium transition-colors"
              >
                {t('vcredist.retry', '重试')}
              </button>
            </>
          )}

          {(status === 'success' || status === 'failed') && (
            <button
              type="button"
              onClick={onClose}
              className="accent-action min-h-[38px] rounded-xl px-4 py-2 text-sm font-medium transition-colors"
            >
              {t('common.confirm', '确定')}
            </button>
          )}
        </ModalFooter>
      )}
    </ModalDialog>
  );
}
