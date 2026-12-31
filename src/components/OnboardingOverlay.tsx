import { useEffect, useRef, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '@/stores/appStore';
import { loggers } from '@/utils/logger';
import { isPageVisible, startVisibilityAwarePolling } from '@/utils/visibilityPolling';
import { isDebugVersion } from '@/services/updateService';
import type {
  Driver as DriverInstance,
  DriverConfig as DriverFactoryOptions,
  DriverStep as DriveStep,
} from 'driver.js';

type DriverFactory = (options: DriverFactoryOptions) => DriverInstance;

let driverFactoryPromise: Promise<DriverFactory> | null = null;
const log = loggers.app;

async function loadDriverFactory(): Promise<DriverFactory> {
  if (!driverFactoryPromise) {
    driverFactoryPromise = (async () => {
      try {
        await import('driver.js/dist/driver.css');
        const module = await import('driver.js');
        return module.driver;
      } catch (error) {
        // 动态导入临时失败时允许后续重试
        driverFactoryPromise = null;
        throw error;
      }
    })();
  }
  return driverFactoryPromise;
}

function isOverlayCandidateVisible(element: Element): boolean {
  if (typeof element !== 'object' || element === null) return true;

  const maybeHasAttr =
    typeof (element as { hasAttribute?: unknown }).hasAttribute === 'function'
      ? (name: string) => element.hasAttribute(name)
      : () => false;
  const maybeGetAttr =
    typeof (element as { getAttribute?: unknown }).getAttribute === 'function'
      ? (name: string) => element.getAttribute(name)
      : () => null;
  const maybeMatches =
    typeof (element as { matches?: unknown }).matches === 'function'
      ? (selector: string) => element.matches(selector)
      : () => false;
  const maybeClosest =
    typeof (element as { closest?: unknown }).closest === 'function'
      ? (selector: string) => element.closest(selector)
      : () => null;

  if (maybeHasAttr('hidden') || maybeClosest('[hidden], [inert]')) {
    return false;
  }

  // WelcomeDialog 的 Suspense 加载占位符有意使用 `.fixed.inset-0.z-50` + `aria-hidden`
  // 阻塞新用户引导，因此仅对非该占位的语义模态元素排除 aria-hidden="true"。
  const isFixedZ50Placeholder = maybeMatches('.fixed.inset-0.z-50');
  if (!isFixedZ50Placeholder && maybeGetAttr('aria-hidden') === 'true') {
    return false;
  }

  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const style = window.getComputedStyle(element);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse'
      ) {
        return false;
      }
    } catch {
      // 忽略测试桩元素
    }
  }

  if (
    !isFixedZ50Placeholder &&
    typeof (element as { getClientRects?: unknown }).getClientRects === 'function'
  ) {
    return element.getClientRects().length > 0;
  }

  return true;
}

/**
 * 检查当前是否有任何模态弹窗正在显示。
 * 涵盖所有可见的原生 `dialog[open]`、`[aria-modal="true"]`（含 dialog/alertdialog）
 * 以及 z-50 级 fixed 遮罩（如 WelcomeDialog 加载占位）。
 */
export function hasActiveModal(root: Pick<Document, 'querySelectorAll'> = document): boolean {
  const overlays = root.querySelectorAll(
    'dialog[open], [aria-modal="true"], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], .fixed.inset-0.z-50',
  );
  return Array.from(overlays).some((element) => isOverlayCandidateVisible(element));
}

/**
 * 新用户引导覆盖层
 * 使用 driver.js 高亮连接设置面板，引导用户完成首次配置。
 * 会等待所有模态弹窗（Welcome、安装确认等）关闭后再显示。
 */
export function OnboardingOverlay() {
  const { t } = useTranslation();
  const { onboardingCompleted, setOnboardingCompleted, setShowAddTaskPanel, projectInterface } =
    useAppStore();

  const isDevMode = useMemo(
    () => import.meta.env.DEV || isDebugVersion(projectInterface?.version),
    [projectInterface?.version],
  );

  const driverRef = useRef<DriverInstance | null>(null);
  const startedRef = useRef(false);
  const lifecycleRef = useRef(0);
  // 仅合法完成路径置 true；组件卸载触发的 destroy 走 false 分支，下次重新弹出
  const tourFinishedRef = useRef(false);

  // 启动 driver.js 引导
  const startTour = useCallback(async (generation: number) => {
    if (generation !== lifecycleRef.current || startedRef.current || onboardingCompleted) return;

    const element = document.getElementById('connection-panel');
    if (!element) return;

    startedRef.current = true;

    const connectDescription =
      projectInterface?.name === 'FGAA'
        ? t('fgaa:onboarding.connectMessage', { defaultValue: t('onboarding.message') })
        : t('onboarding.message');

    const steps: DriveStep[] = [
      {
        element: '#connection-panel',
        popover: {
          title: t('onboarding.title'),
          description: connectDescription,
          side: 'left',
          align: 'start',
          showButtons: ['next'],
          nextBtnText: t('onboarding.next'),
        },
      },
      {
        element: '#tab-bar-area',
        popover: {
          title: t('onboarding.tabBarTitle'),
          description: t('onboarding.tabBarMessage'),
          side: 'bottom',
          align: 'start',
          showButtons: ['next'],
          nextBtnText: t('onboarding.next'),
          // 进入"添加任务"步骤前，先打开面板再推进
          onNextClick: (_el, _step, { driver: d }) => {
            setShowAddTaskPanel(true);
            setTimeout(() => d.moveNext(), 150);
          },
        },
      },
      {
        element: '#add-task-panel',
        popover: {
          title: t('onboarding.addTaskTitle'),
          description: t('onboarding.addTaskMessage'),
          side: 'top',
          align: 'center',
          showButtons: ['next'],
          doneBtnText: t('onboarding.gotIt'),
          onNextClick: (_el, _step, { driver: d }) => {
            tourFinishedRef.current = true;
            d.moveNext();
          },
        },
      },
    ];

    try {
      const createDriver = await loadDriverFactory();
      if (generation !== lifecycleRef.current) return;
      const driverInstance = createDriver({
        steps,
        animate: true,
        overlayColor: 'black',
        overlayOpacity: 0.4,
        stagePadding: 6,
        stageRadius: 8,
        allowClose: false,
        popoverClass: 'mxu-onboarding-popover',
        onPopoverRender: (popover) => {
          if (!isDevMode) return;
          const footer = popover.footerButtons;
          if (!footer || footer.querySelector('.mxu-onboarding-skip')) return;
          const btn = document.createElement('button');
          // className 不能包含 "driver-popover"，否则会被 driver.js 的事件嗅探吞掉点击
          btn.className = 'mxu-onboarding-skip';
          btn.type = 'button';
          btn.textContent = t('onboarding.skipDev');
          btn.addEventListener('click', () => {
            tourFinishedRef.current = true;
            driverRef.current?.destroy();
          });
          footer.insertBefore(btn, footer.firstChild);
        },
        onDestroyed: () => {
          // 唯一的 completed 写入口；中途关闭（含关软件）走 false 分支，下次重新弹
          if (tourFinishedRef.current) {
            setOnboardingCompleted(true);
          } else {
            startedRef.current = false;
          }
        },
      });

      driverRef.current = driverInstance;
      driverInstance.drive();
    } catch (err) {
      if (generation !== lifecycleRef.current) return;
      startedRef.current = false;
      log.warn('Failed to load onboarding driver:', err);
    }
  }, [onboardingCompleted, t, setOnboardingCompleted, setShowAddTaskPanel, isDevMode]);

  // 等待所有模态弹窗关闭后再启动引导
  useEffect(() => {
    const generation = ++lifecycleRef.current;
    if (onboardingCompleted || startedRef.current) return;

    let initialDelay: ReturnType<typeof setTimeout> | null = null;
    let startDelay: ReturnType<typeof setTimeout> | null = null;
    let stopModalPoll: (() => void) | null = null;
    let waitingVisibilityForInitial = false;

    const clearPendingTimers = () => {
      if (initialDelay !== null) {
        clearTimeout(initialDelay);
        initialDelay = null;
      }
      if (startDelay !== null) {
        clearTimeout(startDelay);
        startDelay = null;
      }
      if (stopModalPoll) {
        stopModalPoll();
        stopModalPoll = null;
      }
    };

    const scheduleStartTour = (delayMs: number) => {
      if (startDelay !== null) {
        clearTimeout(startDelay);
      }
      startDelay = setTimeout(() => {
        startDelay = null;
        if (!isPageVisible()) {
          waitingVisibilityForInitial = true;
          return;
        }
        void startTour(generation);
      }, delayMs);
    };

    const beginModalCheck = () => {
      if (!isPageVisible()) {
        waitingVisibilityForInitial = true;
        return;
      }
      waitingVisibilityForInitial = false;

      // 如果此时没有模态弹窗，直接启动
      if (!hasActiveModal()) {
        void startTour(generation);
        return;
      }

      // 否则在页面可见时轮询等待模态弹窗关闭（后台暂停，回前台立即复检）
      if (stopModalPoll) return;
      stopModalPoll = startVisibilityAwarePolling({
        intervalMs: 200,
        runImmediately: false,
        refreshOnFocus: false,
        onPoll: () => {
          if (!hasActiveModal()) {
            stopModalPoll?.();
            stopModalPoll = null;
            // 模态弹窗关闭后再延迟一小段时间，让退出动画完成
            scheduleStartTour(300);
          }
        },
      });
    };

    const handleVisibility = () => {
      if (waitingVisibilityForInitial && isPageVisible()) {
        beginModalCheck();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    // 先等一个初始延迟，让界面和可能的模态弹窗都渲染完成
    initialDelay = setTimeout(() => {
      initialDelay = null;
      beginModalCheck();
    }, 600);

    return () => {
      lifecycleRef.current++;
      startedRef.current = false;
      document.removeEventListener('visibilitychange', handleVisibility);
      clearPendingTimers();
      if (driverRef.current?.isActive()) {
        driverRef.current.destroy();
      }
    };
  }, [onboardingCompleted, startTour]);

  // driver.js 自己管理 DOM，这个组件不需要渲染任何内容
  return null;
}
