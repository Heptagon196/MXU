import React from 'react';
import ReactDOM from 'react-dom/client';
import { Provider as TooltipProvider } from '@radix-ui/react-tooltip';
import App from './App';
import { ProductShell } from './fgaa/ProductShell';
import { useAppStore } from './stores/appStore';
import { hydrateInitialTheme } from './themes/bootCache';
import { ensureLocaleResourcesLoaded, getCurrentLanguage } from './i18n';
import { ensureFgaaLocaleLoaded, scheduleFgaaFallbackLocalePreload } from './fgaa/i18n';
import './index.css';

export async function mountApp(hostReadyPromise?: Promise<unknown>) {
  hydrateInitialTheme({
    applyStore: ({ theme, accentColor }) => {
      useAppStore.setState({ theme, accentColor });
    },
  });
  const initialLang = getCurrentLanguage();
  try {
    await Promise.all([
      ensureLocaleResourcesLoaded(initialLang),
      ensureFgaaLocaleLoaded(initialLang),
    ]);
  } catch (error) {
    console.error('[i18n] Failed to preload initial locale:', initialLang, error);
    if (initialLang !== 'en-US') {
      try {
        await ensureFgaaLocaleLoaded('en-US');
      } catch {
        /* fallback failure already logged */
      }
    }
  }
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <TooltipProvider delayDuration={300}>
        <ProductShell hostReadyPromise={hostReadyPromise}>
          {(automationVisible, mobileSurface) => (
            <App
              settingsInProductShell
              titleBarInProductShell
              automationVisible={automationVisible}
              mobileSurface={mobileSurface}
            />
          )}
        </ProductShell>
      </TooltipProvider>
    </React.StrictMode>,
  );
  scheduleFgaaFallbackLocalePreload(initialLang);
}
