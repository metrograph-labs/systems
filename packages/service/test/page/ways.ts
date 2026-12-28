import type { PageLifecycleSource } from "../../src/browser.ts";

// The three ways to close a page, as cases, and the tracker that reads their events. The page gate (gate.ts) makes each
// way in a real browser. src/browser/ways.test.ts sends the same events to the ports of a page, with no browser.

/** This type is one event of the window that ends a page or brings it back, and the state that the page gets. */
export interface PageMove {
  readonly type: "pagehide" | "pageshow";
  /** True tells that the page goes into the back/forward cache, or comes from it. */
  readonly persisted: boolean;
  readonly to: "terminated" | "frozen" | "active";
}

/** This type is one way to close a page. */
export interface Way {
  readonly name: string;
  /** This is the last event that the page gets. The stop of the service is in the task of this event. */
  readonly closes: PageMove;
  /** This is the event of a return to the same page, or null when the page cannot come back. */
  readonly returns: PageMove | null;
}

export const CLOSE: Way = { name: "a close of the page", closes: { type: "pagehide", persisted: false, to: "terminated" }, returns: null };
export const LEAVE: Way = { name: "a navigation that ends the page", closes: { type: "pagehide", persisted: false, to: "terminated" }, returns: null };
export const KEEP: Way = {
  name: "a navigation that keeps the page in the back/forward cache",
  closes: { type: "pagehide", persisted: true, to: "frozen" },
  returns: { type: "pageshow", persisted: true, to: "active" },
};

/** These are the ways to close a page. */
export const WAYS: readonly Way[] = [CLOSE, LEAVE, KEEP];

/** This type is the part of a window that the tracker listens to. */
export interface PageWindow {
  addEventListener(type: "pagehide" | "pageshow", listener: (event: { readonly persisted: boolean }) => void): void;
}

/**
 * This function makes a tracker with the shape and the states of `page-lifecycle-tracker`, for the events of the ways.
 * `told` receives each event before the page changes its state, thus the run that the event ends is still the current one.
 */
export const tracker = (window: PageWindow, first: string, told: (move: PageMove) => void = () => {}): PageLifecycleSource => {
  let state = first;
  const listeners = new Set<(transition: { readonly to: string }) => void>();
  const move = (one: PageMove): void => {
    try {
      told(one);
    } finally {
      // a report that throws does not stop the stop of the page
      if (one.to !== state) {
        state = one.to;
        for (const listener of [...listeners]) listener({ to: one.to });
      }
    }
  };
  window.addEventListener("pagehide", ({ persisted }) => move({ type: "pagehide", persisted, to: persisted ? "frozen" : "terminated" }));
  // the first load of a page gives a `pageshow` too, and it is not a return
  window.addEventListener("pageshow", ({ persisted }) => {
    if (persisted) move({ type: "pageshow", persisted, to: "active" });
  });
  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
};
