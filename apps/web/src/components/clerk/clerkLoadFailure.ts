import { useClerk } from "@clerk/react";

let customRetryHandler: (() => void) | null = null;

export function setClerkLoadRetryHandler(handler: (() => void) | null): void {
  customRetryHandler = handler;
}

export function useClerkLoadFailed() {
  return useClerk().status === "error";
}

export function retryClerkLoad() {
  if (customRetryHandler) {
    customRetryHandler();
    return;
  }
  // Clerk caches its failed script load for the life of the page and never
  // retries, so a reload is the only recovery.
  window.location.reload();
}
