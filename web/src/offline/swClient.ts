// Service Worker registration and safe update activation without losing unsaved text.

let waitingWorker: ServiceWorker | null = null;
let reloadingForUpdate = false;
let onUpdateAvailable: ((available: boolean) => void) | null = null;

export function setSwUpdateListener(fn: (available: boolean) => void) {
  onUpdateAvailable = fn;
  if (waitingWorker) fn(true);
}

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  // In vite dev sw.js may not exist; fail silently so local development stays unaffected.
  const register = async () => {
    try {
      const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      const checkWaiting = () => {
        if (reg.waiting && navigator.serviceWorker.controller) {
          waitingWorker = reg.waiting;
          onUpdateAvailable?.(true);
        }
      };
      checkWaiting();

      reg.addEventListener('updatefound', () => {
        const next = reg.installing;
        if (!next) return;
        next.addEventListener('statechange', () => {
          if (next.state === 'installed' && navigator.serviceWorker.controller) {
            waitingWorker = next;
            onUpdateAvailable?.(true);
          }
        });
      });

      navigator.serviceWorker.addEventListener('controllerchange', () => {
        // Reload ONLY when the user explicitly clicked "Update" (never over unsaved edits).
        if (reloadingForUpdate) {
          reloadingForUpdate = false;
          window.location.reload();
        }
      });

      // Check for updates when returning to the tab.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          void reg.update().catch(() => {});
        }
      });
    } catch {
      // In dev mode without sw.js or in private windows, continue normally without SW.
    }
  };

  if (document.readyState === 'complete') void register();
  else window.addEventListener('load', () => void register(), { once: true });
}

export async function applyServiceWorkerUpdate(beforeActivate?: () => Promise<void>): Promise<void> {
  if (!waitingWorker) return;
  if (beforeActivate) await beforeActivate();
  reloadingForUpdate = true;
  waitingWorker.postMessage({ type: 'SKIP_WAITING' });
}

export function requestPersistentStorage() {
  try {
    void navigator.storage?.persist?.().catch(() => {});
  } catch {}
}
