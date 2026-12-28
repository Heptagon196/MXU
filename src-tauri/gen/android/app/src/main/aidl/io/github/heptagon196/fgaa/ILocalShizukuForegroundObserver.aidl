package io.github.heptagon196.fgaa;

/**
 * Synchronous (non-oneway) Binder observer registered by the host app inside LocalShizukuService.
 * Because the Shizuku UserService runs as root/shell (never frozen by OEM app freezers such as
 * HyperOS greezer / ColorOS Hans / OriginOS Pem), pushing foreground transitions over a
 * synchronous Binder call both delivers immediate updates and triggers sync-binder thaw when
 * the host app process has been frozen in the background.
 */
interface ILocalShizukuForegroundObserver {
    boolean onForegroundStateChanged(
        String foregroundPkg,
        boolean screenInteractive,
        boolean screenLocked,
        long generation,
        long observedAtNs
    ) = 1;
}
