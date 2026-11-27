/**
 * Test helpers for Pandora components.
 *
 * These utilities are re-exported as the `testing` namespace from the main
 * entry (`import { testing } from '@aegis-framework/pandora'`). They smooth
 * over the async nature of component rendering so your specs can assert
 * against stable DOM: wait for microtask renders to flush, mount a tag into
 * the document, and reset global Registry state between cases.
 */

import Component from './Component.js';
import Registry from './Registry.js';

/**
 * Flush pending microtask renders.
 *
 * Pandora batches state changes into microtask-scheduled renders. Call
 * `flush` after mutating state so the DOM reflects those changes before your
 * assertions run. Two passes are awaited to cover renders that queue further
 * microtasks during the first pass.
 *
 * @returns A promise that resolves once queued renders have settled.
 *
 * @example
 * const el = await mount('my-counter');
 * el.count = 3;
 * await flush();
 * expect(el.textContent).toContain('3');
 */
export const flush = async (): Promise<void> => {
  await new Promise<void>((resolve) => queueMicrotask(resolve));

  await new Promise<void>((resolve) => queueMicrotask(resolve));
};

/**
 * Wait until a component reports that it is ready.
 *
 * Resolves immediately if `element.isReady` is already `true`. Otherwise it
 * listens for the component's `pandora:ready` event and also polls on a short
 * timer, rejecting if the component does not finish its first render within
 * `timeout` milliseconds. It avoids `requestAnimationFrame`, whose callbacks
 * are suspended when the page isn't painting (headless runs, background tabs),
 * which would otherwise hang the wait even after the component became ready.
 *
 * @param element - The component element to observe.
 * @param timeout - How long to wait before rejecting, in milliseconds. Defaults to 5000.
 * @returns A promise that resolves once the component is ready.
 *
 * @example
 * const el = document.querySelector('user-avatar')!;
 * await whenReady(el);
 */
export const whenReady = (element: Element, timeout: number = 5000): Promise<void> => {
  const comp = element as Component;

  if (comp.isReady) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      clearInterval(poll);
      element.removeEventListener('pandora:ready', onReady);
    };

    const onReady = () => {
      if (comp.isReady) {
        cleanup();
        resolve();
      }
    };

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Component <${element.tagName.toLowerCase()}> did not become ready within ${timeout}ms`));
    }, timeout);

    // Prefer the component's own readiness event, but also poll on a timer as a
    // fallback. We deliberately avoid `requestAnimationFrame` here: rAF callbacks
    // are suspended when the page isn't painting (headless runs, background tabs),
    // which would hang the wait even though the component is ready.
    element.addEventListener('pandora:ready', onReady);

    const poll = setInterval(onReady, 16);
  });
};

/**
 * Reset Registry state between tests.
 *
 * Clears every state key, subscription, and middleware so each spec starts
 * from a clean slate. Component class registrations are not touched. Call
 * this in a `beforeEach` to isolate tests from one another.
 *
 * @example
 * beforeEach(() => {
 *   resetRegistry();
 * });
 */
export const resetRegistry = (): void => {
  Registry.clearState();
  Registry.clearSubscriptions();
  Registry.clearMiddleware();
};

/**
 * Create a component, append it to the DOM, and wait for it to be ready.
 *
 * Wraps the tag in a throwaway container so that attributes and children
 * are parsed in a single pass. Defaults to mounting into `document.body`
 * when no container is provided.
 *
 * @param tagName - The custom element tag to mount (for example `'my-counter'`).
 * @param container - The parent node to append into. Defaults to `document.body`.
 * @param innerHTML - Optional markup to place inside the element's opening and closing tags.
 * @returns The mounted component once it has finished its first render.
 *
 * @example
 * const el = await mount<MyGreeting>('my-greeting', document.body, '<span slot="name">Ada</span>');
 * expect(el.textContent).toContain('Ada');
 */
export const mount = async <T extends Component = Component>(tagName: string, container?: Element, innerHTML?: string): Promise<T> => {
  const root = container ?? document.body;
  const wrapper = document.createElement('div');

  wrapper.innerHTML = `<${tagName}>${innerHTML ?? ''}</${tagName}>`;

  const element = wrapper.firstElementChild as T;

  root.appendChild(element);
  await whenReady(element);

  return element;
};
