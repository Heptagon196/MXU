import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, FolderOpen } from 'lucide-react';
import { exit } from '@tauri-apps/plugin-process';
import { ModalBody, ModalDialog, ModalFooter, ModalHeader } from '@/components/ui/Modal';

export type BadPathType = 'root' | 'temp' | 'missing_interface';

interface BadPathModalProps {
  show: boolean;
  type: BadPathType;
}

export function BadPathModal({ show, type }: BadPathModalProps) {
  const { t } = useTranslation();
  const titleId = useId();

  const handleExit = async () => {
    await exit(0);
  };

  const { title, description } = {
    root: {
      title: t('badPath.rootTitle', '别把程序放在磁盘根目录啦！'),
      description: t(
        'badPath.rootDescription',
        '程序放在 C盘、D盘 这种根目录下会出问题的。找个文件夹放进去再用吧，比如「D:\\我的软件\\」之类的。',
      ),
    },
    temp: {
      title: t('badPath.tempTitle', '你好像直接双击压缩包里的程序了'),
      description: t(
        'badPath.tempDescription',
        '程序现在在临时目录里跑着呢，一关掉可能就没了。先把压缩包解压到一个文件夹里，再打开里面的程序吧。',
      ),
    },
    missing_interface: {
      title: t('badPath.missingInterfaceTitle'),
      description: t('badPath.missingInterfaceDescription'),
    },
  }[type];

  return (
    <ModalDialog
      open={show}
      onClose={() => {}}
      role="alertdialog"
      ariaLabelledBy={titleId}
      closeOnBackdrop={false}
      closeOnEscape={false}
      panelClassName="max-w-md"
    >
      <ModalHeader
        titleId={titleId}
        title={t('badPath.title', '程序位置不对')}
        icon={<AlertTriangle className="h-4 w-4" />}
        iconClassName="bg-warning/15 text-warning"
      />

      <ModalBody className="space-y-4">
        <div className="flex flex-col items-center space-y-3 text-center">
          <div className="flex h-16 w-16 items-center justify-center rounded-full bg-warning/10">
            <FolderOpen className="h-8 w-8 text-warning" aria-hidden="true" />
          </div>
          <div className="space-y-2">
            <p className="font-medium text-text-primary">{title}</p>
            <p className="text-sm leading-relaxed text-text-secondary">{description}</p>
          </div>
        </div>

        <div className="rounded-xl border border-border/70 bg-bg-tertiary/60 p-3">
          <p className="text-xs leading-relaxed text-text-muted">
            {t(
              'badPath.hint',
              '小提示：建议解压到一个专门的文件夹，比如「D:\\MaaXXX」，别放桌面或者下载文件夹，那样更方便管理。',
            )}
          </p>
        </div>
      </ModalBody>

      <ModalFooter>
        <button
          type="button"
          onClick={() => {
            void handleExit();
          }}
          className="accent-action min-h-[38px] rounded-xl px-4 py-2 text-sm font-medium transition-colors"
        >
          {t('badPath.exit', '退出程序')}
        </button>
      </ModalFooter>
    </ModalDialog>
  );
}
