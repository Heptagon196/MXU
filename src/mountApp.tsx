import React from 'react';
import ReactDOM from 'react-dom/client';
import { Provider as TooltipProvider } from '@radix-ui/react-tooltip';
import App from './App';
import { ProductShell } from './fgaa/ProductShell';
import './i18n';
import './index.css';

export function mountApp(hostReadyPromise?: Promise<unknown>) {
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
}
