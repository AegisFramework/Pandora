import { nothing, render as litRender, type TemplateResult } from 'lit-html';

import { keepFocusAndScroll } from './RenderState.js';
import type { AttrHandler, Style, SubscribeHandler, TemplateFunction, TemplateValue } from './Types.js';
import {
  ATTR_HANDLERS,
  callAsync,
  deserializeCSS,
  findDelegateMatch,
  isTemplateResult,
  LISTEN_HANDLERS,
  parseAttributeValue,
  PROP_ATTRIBUTES,
  resolveListenerTarget,
  STYLE_METADATA,
  SUBSCRIBE_HANDLERS,
  WATCH_HANDLERS,
  writePendingAttributes,
} from './Util.js';

/** The connected instances of each component class, by class. */
const CONNECTED_INSTANCES = new WeakMap<object, Set<Component>>();

/** What `connectedInstances()` returns for a class with none. */
const NO_INSTANCES: ReadonlySet<never> = new Set();

/**
 * Takes the properties an element was given before its class was defined:
 * `element.items = [...]` on an element the parser created before the
 * script that defines it ran. The class's own fields would hide them, so
 * they're taken off the element before any field is initialized, and
 * `connectedCallback` assigns them again, through the class's setters.
 */
const takeValuesBeforeUpgrade = (element: HTMLElement): Map<string, unknown> | undefined => {
  const keys = Object.keys(element);

  if (keys.length === 0) {
    return undefined;
  }

  const slots = element as unknown as Record<string, unknown>;
  const values = new Map<string, unknown>();

  for (const key of keys) {
    values.set(key, slots[key]);
    delete slots[key];
  }

  return values;
};

/**
 * The base class every Pandora component extends.
 *
 * `Component` is a thin layer over the native `HTMLElement` that wires up
 * Pandora's reactive lifecycle: subclasses declare state with decorators like
 * `@State`, `@Attribute`, and `@Property`, and the base class takes care of
 * registering the tag, batching state changes into microtask-scheduled
 * renders, managing attributes, and running mount and unmount hooks. Most of
 * the time you only implement `render()` and let the decorators do the rest.
 *
 * Rendering is batched on the microtask queue. Multiple synchronous property
 * updates in the same tick coalesce into a single `render()` call. If you
 * need a synchronous render, call `forceRender()`; if you need to group
 * changes explicitly, wrap them in `batch()`.
 *
 * @example
 * import { Component, Register, State, html } from '@aegis-framework/pandora';
 *
 * @Register('my-greeting')
 * class MyGreeting extends Component {
 *   @State() name = 'world';
 *
 *   render() {
 *     return html`<p>Hello, ${this.name}.</p>`;
 *   }
 * }
 *
 * // <my-greeting></my-greeting>
 */
class Component extends HTMLElement {
  /**
   * Values the element was given before its class was defined. Declared
   * first, so it's taken before any field initializer can hide them.
   *
   * @internal
   */
  private _valuesBeforeUpgrade: Map<string, unknown> | undefined = takeValuesBeforeUpgrade(this);

  /**
   * The elements inside the component that have been scrolled, so a string
   * render can scroll their replacements back to the same place.
   *
   * @internal
   */
  protected _scrolledElements: Set<Element> = new Set();

  /**
   * The class this instance was counted under in `connectedInstances()`
   * while it's connected.
   *
   * @internal
   */
  private _connectedAs?: object;

  /**
   * The inner HTML the component was mounted with, captured before the first
   * render runs. Exposed publicly as `slotContent`.
   *
   * @internal
   */
  protected _children: string;

  /**
   * Tracks whether the element is currently in the DOM. Flipped in
   * `connectedCallback` / `disconnectedCallback` and surfaced publicly as
   * `isConnected`.
   *
   * @internal
   */
  protected _connected: boolean;

  /**
   * Flips to `true` once the first mount (including `didMount` and the initial
   * render) has finished. Surfaced publicly as `isReady`.
   *
   * @internal
   */
  protected _isReady: boolean;

  /**
   * Remembers whether this instance has ever been mounted. We flip it on
   * after `didMount` so `isFirstMount` stays `true` for the duration of that
   * hook and only becomes `false` on later reconnects (or as soon as one
   * begins, when it comes while `didMount` still runs).
   *
   * @internal
   */
  protected _hasBeenMounted: boolean;

  /**
   * Whether `didMount()` has been called. A connection runs `didMount()`
   * until then and `didReconnect()` afterwards, so one that begins while an
   * earlier connection's `didMount()` still runs doesn't run it again.
   *
   * @internal
   */
  protected _didMountStarted: boolean;

  /**
   * Whether the element has been connected before. Its first connection
   * takes the markup the page wrote inside it (`slotContent`); a later one
   * can't, because a first connection that ended before its mount finished
   * may have rendered over that markup already.
   *
   * @internal
   */
  protected _hasBeenConnected: boolean;

  /**
   * Bumps when the element connects and when it disconnects, so a
   * connection still mounting after an `await` can tell that the element
   * left the page (and maybe came back) meanwhile, and stop.
   *
   * @internal
   */
  protected _connectionId: number;

  /**
   * Gates decorator-driven re-renders so that field initializer assignments
   * during construction don't queue a render. Set to `true` after the first
   * render completes, so subsequent `@State` / `@Attribute` writes during
   * `didMount` and later hooks can schedule renders.
   *
   * @internal
   */
  protected _initRenderDone: boolean;

  /**
   * Bumps on every render, letting queued microtask renders detect that they
   * have been superseded and bail out before writing to the DOM.
   *
   * @internal
   */
  protected _renderId: number;

  /**
   * Tracks whether a microtask render is already queued, so repeated
   * `_queueRender` calls in the same tick coalesce into a single render.
   *
   * @internal
   */
  protected _renderQueued: boolean;

  /**
   * The kind of output (`'string'` or `'lit'`) applied by the last render that
   * actually wrote to the DOM. Lets `_render` detect a switch between string
   * and lit-html output and reset the render root so the incoming renderer
   * starts from a clean slate instead of inheriting the other's stale nodes.
   *
   * @internal
   */
  protected _lastRenderType?: 'string' | 'lit';

  /**
   * The object-form style currently applied through `setStyle`. Persisted so
   * that merge-mode updates can layer new rules on top of previous ones.
   *
   * @internal
   */
  protected _style: Style;

  /**
   * `true` while a `batch()` callback is executing. Used by the reactive
   * setters to defer watcher and render scheduling until the batch flushes.
   *
   * @internal
   */
  protected _batching: boolean;

  /**
   * Records reactive changes while a `batch()` is open so watchers and
   * `didChange` don't observe intermediate state. Flushed once at the end of
   * the batch with first and last values per property.
   *
   * @internal
   */
  protected _batchedChanges: Array<{ property: string; oldValue: unknown; newValue: unknown; shouldRender: boolean; source: string }>;

  /**
   * Backing storage for the custom element tag this class registers under.
   * Populated lazily by the `tag` getter (kebab-casing the class name) or
   * eagerly by `@Register` and the `tag` setter.
   *
   * @internal
   */
  protected static _tag?: string;

  /**
   * Backing storage for a class-level template (string or function). Takes
   * precedence over instance `render()` when set. Read and written through
   * the public `template` accessors.
   *
   * @internal
   */
  protected static _template?: string | TemplateFunction;

  /**
   * Whether a string render gives back focus and scroll positions.
   *
   * A `render()` that returns a string replaces every element inside the
   * component, so the browser loses which one had focus and how far each
   * was scrolled. Turn this on and Pandora finds the replacement of the
   * focused element and of each scrolled one, by its `data-key`, its `id`
   * or its position, and restores them. lit-html renders keep their
   * elements and don't need it.
   *
   * It's off by default because components that already move focus
   * themselves after a render (in `didRender()`) expect it to be lost.
   *
   * @example
   * class TrackList extends Component {
   *   static override keepFocusAndScroll = true;
   * }
   */
  static keepFocusAndScroll: boolean = false;

  /**
   * Backing storage for attributes registered manually through the
   * `observedAttributes` setter. Merged with `@Attribute` / `@Property`
   * metadata in the getter.
   *
   * @internal
   */
  protected static _observedAttributes: string[] = [];

  /**
   * The adopted `CSSStyleSheet` shared across every instance of this tag.
   * We keep one per class so `setStyle` on one instance styles them all.
   *
   * @internal
   */
  protected static _styleSheet: CSSStyleSheet | null = null;

  /**
   * Object-form style declarations shared across every instance of this tag.
   * `setStyle()` writes to this class-level store because the stylesheet itself
   * is class-wide.
   *
   * @internal
   */
  protected static _sharedStyle: Style = {};

  // Registry integration hooks

  /**
   * Set by `Registry._init` to notify the registry whenever an instance
   * finishes `connectedCallback`. Left unset when the registry isn't loaded.
   *
   * @internal
   */
  static _onMount?: (component: Component, tag: string) => void;

  /**
   * Set by `Registry._init` to notify the registry after
   * `disconnectedCallback` finishes tearing an instance down.
   *
   * @internal
   */
  static _onUnmount?: (component: Component, tag: string) => void;

  /**
   * Set by `Registry._init` to route lifecycle errors through the registry's
   * error handler. When unset, errors rethrow from the lifecycle method.
   *
   * @internal
   */
  static _onError?: (error: Error, component: Component, tag: string, lifecycle: string) => void;

  /**
   * Set by `Registry._init` so the registry can transform values flowing
   * through reactive setters and render output (currently `render` middleware).
   *
   * @internal
   */
  static _applyMiddleware?: (type: string, component: Component, value: unknown, renderType?: 'string' | 'lit') => unknown;

  /**
   * Set by `Registry._init`. Lets `Component` cheaply skip the middleware
   * bridge when no middleware of a given type is registered.
   *
   * @internal
   */
  static _hasMiddleware?: (type: string) => boolean;

  // Registry integration hooks for @Subscribe

  /**
   * Set by `Registry._init`. Subscribes an instance to a global state key
   * and returns an unsubscribe function. Used to wire up `@Subscribe`
   * handlers on mount.
   *
   * @internal
   */
  static _subscribe?: (stateKey: string, callback: (newVal: unknown, oldVal: unknown) => void) => () => void;

  /**
   * Set by `Registry._init`. Reads the current value for a global state key
   * so `@Subscribe` fields can seed themselves on activation.
   *
   * @internal
   */
  static _getGlobalState?: (stateKey: string) => unknown;

  /**
   * Set by `Registry._init`. Applies the current implementation registered
   * with `Registry.evolve()` so that instances created after `evolve` pick up
   * the latest behavior.
   *
   * @internal
   */
  static _applyCurrentImplementation?: (instance: Component, tag: string) => void;

  /**
   * Activates a single `@Subscribe` handler on an instance, hooking it into
   * the registry's global state so the field tracks the chosen state key.
   * Safe to call more than once — any prior subscription in the handler's
   * slot is torn down first.
   *
   * @internal
   */
  static _activateSubscription(instance: Component, handler: SubscribeHandler): void {
    if (!Component._subscribe) {
      return;
    }

    const inst = instance as unknown as Record<symbol, unknown>;

    // Tear down any prior subscription occupying this handler's slot so
    // repeated activations don't double-fire on state changes.
    if (inst[handler.unsubKey]) {
      (inst[handler.unsubKey] as () => void)();
      inst[handler.unsubKey] = undefined;
    }

    inst[handler.unsubKey] = Component._subscribe(handler.stateKey, (newVal: unknown) => {
      const oldVal = inst[handler.valueKey];

      if (oldVal === newVal) {
        return;
      }

      inst[handler.valueKey] = newVal;
      instance.didChange(handler.propertyKey, oldVal, newVal, 'consumer');

      if (instance.isReady) {
        (instance as unknown as { _queueRender: () => void })._queueRender();
      }
    });

    const current = Component._getGlobalState?.(handler.stateKey);

    if (current !== undefined) {
      inst[handler.valueKey] = current;
    }
  }

  /**
   * The list of attributes the browser will notify Pandora about.
   *
   * This is the standard custom-elements introspection hook. It merges any
   * attributes you registered manually with the ones declared through
   * `@Attribute` and `@Property({ attribute })` decorators, so you rarely need
   * to set it by hand.
   *
   * @returns The tag names of observed attributes, with duplicates removed.
   *
   * @example
   * class MyButton extends Component {
   *   @Attribute() disabled = false;
   * }
   *
   * MyButton.observedAttributes; // ['disabled']
   */
  static get observedAttributes(): string[] {
    if (typeof Symbol.metadata !== 'undefined') {
      const meta = (this as any)[Symbol.metadata];
      const metaAttrs = meta?.[PROP_ATTRIBUTES] as string[] | undefined;

      if (metaAttrs?.length) {
        return [...new Set([...this._observedAttributes, ...metaAttrs])];
      }
    }

    return this._observedAttributes;
  }

  /**
   * Overrides the list of observed attributes for this class.
   *
   * Prefer `@Attribute` / `@Property({ attribute })` instead — they keep the
   * attribute list and the reactive field in sync automatically. Setting
   * this by hand is an escape hatch for integrations that need to declare
   * attributes without decorators.
   *
   * @param value - The attribute names the component should react to.
   */
  static set observedAttributes(value: string[]) {
    this._observedAttributes = value;
  }

  /**
   * The custom element tag this component registers under.
   *
   * If you used `@Register('my-tag')` the tag is whatever you passed in. If
   * you didn't, Pandora derives one from the class name by converting it to
   * kebab-case (`MyGreeting` becomes `my-greeting`).
   *
   * @returns The tag name the component is known by in the DOM.
   *
   * @example
   * @Register('user-avatar')
   * class UserAvatar extends Component {}
   * UserAvatar.tag; // 'user-avatar'
   *
   * class ThemeToggle extends Component {}
   * ThemeToggle.tag; // 'theme-toggle' — derived from the class name
   */
  static get tag(): string {
    if (typeof this._tag === 'undefined') {
      let tag = this.name;
      const matches = tag.match(/([A-Z])/g);

      if (matches !== null) {
        for (const match of matches) {
          tag = tag.replace(match, `-${match}`.toLowerCase());
        }
      }

      this._tag = tag.slice(1);
    }

    return this._tag;
  }

  /**
   * Overrides the tag name this component registers under.
   *
   * `@Register('my-tag')` is the preferred way to set this. Use the setter
   * when you need to assign a tag programmatically before calling
   * `register()` yourself.
   *
   * @param value - The custom element tag (must contain a hyphen).
   */
  static set tag(value: string) {
    this._tag = value;
  }

  /**
   * The class-level template used in place of `render()` when defined.
   *
   * Pandora picks this up automatically from an HTML `<template id="my-tag">`
   * on first mount, or you can assign a string or a function that returns
   * one. When set, it takes precedence over the instance `render()` method.
   *
   * @returns The template, or `undefined` if the component renders through
   * `render()`.
   *
   * @example
   * MyGreeting.template = (self) => `<p>Hello, ${self.name}.</p>`;
   */
  static get template(): string | TemplateFunction | undefined {
    return this._template;
  }

  /**
   * Replaces the class-level template and refreshes every mounted instance.
   *
   * Assigning a new template triggers `forceRender()` on every live element
   * of this tag, so the UI picks up the new markup immediately. Pass a
   * string for static markup, or a function `(self) => string` when you need
   * access to the instance.
   *
   * @param value - The new template, or `undefined` to clear it.
   *
   * @example
   * // Swap the greeting template at runtime.
   * MyGreeting.template = '<p>Welcome back.</p>';
   */
  static set template(value: string | TemplateFunction | undefined) {
    this._template = value;

    if (value !== undefined) {
      document.querySelectorAll(this.tag).forEach((instance) => {
        if (instance instanceof Component && instance._isReady) {
          instance.forceRender();
        }
      });
    }
  }

  /**
   * Initializes a component instance.
   *
   * The browser calls this for you when the element is created — either
   * through `document.createElement('my-tag')`, `new MyTag()`, or when the
   * parser encounters the tag in HTML. Subclasses rarely need to override
   * it; reach for `willMount()` or `didMount()` for setup work. If you do
   * override, remember to call `super()` first.
   *
   * @example
   * class MyCounter extends Component {
   *   constructor() {
   *     super();
   *     // your own setup here
   *   }
   * }
   */
  constructor() {
    super();
    this._children = '';
    this._connected = false;
    this._isReady = false;
    this._hasBeenMounted = false;
    this._didMountStarted = false;
    this._hasBeenConnected = false;
    this._connectionId = 0;
    this._initRenderDone = false;
    this._renderId = 0;
    this._renderQueued = false;
    this._style = {};
    this._batching = false;
    this._batchedChanges = [];
    this._trackScrolling(this);
  }

  /**
   * The instances of this class that are in the document right now, in the
   * order they connected. Only instances of exactly this class: a subclass
   * has its own set. Use it to reach every live instance without searching
   * the DOM, including the ones inside other components' shadow roots.
   *
   * The set is live: it changes as instances connect and disconnect. Copy it
   * (`[...Dialog.connectedInstances()]`) before iterating if what you do can
   * add or remove components.
   *
   * @returns A read-only view of the connected instances.
   *
   * @example
   * for (const dialog of Dialog.connectedInstances()) {
   *   dialog.close();
   * }
   */
  static connectedInstances<T extends typeof Component>(this: T): ReadonlySet<InstanceType<T>> {
    return (CONNECTED_INSTANCES.get(this) ?? NO_INSTANCES) as ReadonlySet<InstanceType<T>>;
  }

  /**
   * Where the component renders: the element itself. `ShadowComponent`
   * returns its shadow root.
   *
   * @internal
   */
  protected _renderRoot(): ParentNode {
    return this;
  }

  /**
   * Notes the elements under `root` that the user (or code) scrolls. Scroll
   * events don't bubble, so this listens in the capture phase.
   *
   * @internal
   */
  protected _trackScrolling(root: EventTarget): void {
    root.addEventListener('scroll', (event) => {
      if (event.target instanceof Element && event.target !== this) {
        this._scrolledElements.add(event.target);
      }
    }, { capture: true, passive: true });
  }

  /**
   * Assigns the values the element was given before its class was defined,
   * through the class's own setters and reactive fields.
   *
   * @internal
   */
  private _assignValuesBeforeUpgrade(): void {
    const values = this._valuesBeforeUpgrade;

    if (values === undefined) {
      return;
    }

    this._valuesBeforeUpgrade = undefined;

    const tag = (this.constructor as typeof Component).tag;

    for (const [key, value] of values) {
      try {
        (this as unknown as Record<string, unknown>)[key] = value;
      } catch (error) {
        console.warn(`[Pandora] <${tag}> was given \`${key}\` before it was defined, and the value couldn't be kept: ${(error as Error).message}`);
      }
    }
  }

  /**
   * The original inner HTML the component was mounted with.
   *
   * Pandora captures whatever markup lived between the opening and closing
   * tags on first mount, before any render runs. Use this when you want to
   * project user-provided content into your template — it is the string-
   * render equivalent of a light-DOM `<slot>`.
   *
   * @returns The trimmed inner HTML at mount time.
   *
   * @example
   * class MyCard extends Component {
   *   render() {
   *     return `<div class="card">${this.slotContent}</div>`;
   *   }
   * }
   *
   * // <my-card>Hello</my-card> → <div class="card">Hello</div>
   */
  get slotContent(): string {
    return this._children;
  }

  /**
   * Whether the component is currently attached to the DOM.
   *
   * Flips to `true` at the start of `connectedCallback()` and back to
   * `false` at the start of `disconnectedCallback()`, matching the native
   * `Node.isConnected` it shadows. Useful if you're running async work that
   * should stop once the element is removed.
   *
   * @returns `true` while the element is in the document.
   *
   * @example
   * async loadData() {
   *   const data = await fetch('/api/posts').then(r => r.json());
   *   if (!this.isConnected) return; // bail out if the user navigated away
   *   this.items = data;
   * }
   */
  get isConnected(): boolean {
    return this._connected;
  }

  /**
   * Whether the first mount lifecycle (including the initial render) has
   * finished.
   *
   * Prefer `ready()` when you want to run code once the component is ready;
   * this getter is handy when you need a synchronous check — for example
   * inside a parent component that wants to talk to a freshly inserted
   * child. It drops back to `false` as soon as the element is removed, and
   * turns `true` again once a reconnect finishes. An element removed before
   * its mount finished doesn't become ready while it's off the page: the
   * next connection that finishes makes it ready.
   *
   * @returns `true` after `didMount()` (or `didReconnect()`) and the render
   * before it have run, on the connection the element is in now.
   *
   * @example
   * if (avatar.isReady) {
   *   avatar.focus();
   * } else {
   *   avatar.ready(() => avatar.focus());
   * }
   */
  get isReady(): boolean {
    return this._isReady;
  }

  /**
   * Whether this is the component's first time being mounted.
   *
   * `true` during the initial `connectedCallback()` / `didMount()`, `false`
   * on subsequent reconnects (for example if the element is detached and
   * re-attached, or moved in the DOM). Use it to separate first-time setup
   * from re-connect behavior inside lifecycle hooks.
   *
   * An element removed before its first mount reached `didMount()` is still
   * on its first mount when it comes back: that connection runs
   * `didMount()`. One moved while `didMount()` still runs comes back as a
   * reconnection: `isFirstMount` is `false` from then on, and that
   * connection runs `didReconnect()`.
   *
   * @returns `true` until the first mount completes, or until the element
   * connects again while its `didMount()` still runs.
   *
   * @example
   * async didMount() {
   *   if (this.isFirstMount) {
   *     await this.loadInitialData();
   *   }
   * }
   */
  get isFirstMount(): boolean {
    return !this._hasBeenMounted;
  }

  /**
   * Set eagerly at `Registry` module load (not by `_init` like the other
   * hooks) so that `Component.register()` delegates to the registry as soon
   * as the registry module is imported, regardless of init ordering.
   *
   * @internal
   */
  static _registryRegister?: (tag: string, component: typeof Component) => void;

  /**
   * Registers this class as a custom element so the browser will recognise
   * its tag in the DOM.
   *
   * `@Register('my-tag')` is the preferred path — it sets the tag and calls
   * this for you. Call `register()` directly when you're wiring things up
   * without decorators, or when you configured the tag manually through the
   * `tag` setter.
   *
   * @example
   * class MyCounter extends Component {
   *   static tag = 'my-counter';
   *   render() { return `<p>count</p>`; }
   * }
   * MyCounter.register();
   */
  static register(): void {
    if (Component._registryRegister) {
      Component._registryRegister(this.tag, this);
    } else {
      window.customElements.define(this.tag, this);
    }
  }

  /**
   * Whether the component is currently inside a `batch()` call.
   *
   * Mostly useful for code paths that branch on whether an update is part
   * of a larger batched change — for example deciding whether to defer side
   * effects until the batch completes.
   *
   * @returns `true` while a `batch()` callback is running.
   *
   * @example
   * if (!this.isBatching) {
   *   this.logAudit(change);
   * }
   */
  get isBatching(): boolean {
    return this._batching;
  }

  /**
   * Groups several state changes into a single render.
   *
   * Every reactive property assignment you do inside `fn` is collected and
   * replayed after it returns. `@Watch` callbacks and `didChange()` run
   * once each, with the first and last values seen during the batch, and
   * Pandora queues just one render at the end. Net no-ops (setting `A`
   * back to its original value within the same batch) are skipped entirely.
   *
   * @param fn - A synchronous function that performs the property changes.
   *
   * @example
   * class MyCounter extends Component {
   *   @State() count = 0;
   *   @State() label = 'clicks';
   *
   *   reset() {
   *     this.batch(() => {
   *       this.count = 0;
   *       this.label = 'reset';
   *     });
   *     // Only one render runs for both changes.
   *   }
   * }
   */
  batch(fn: () => void): void {
    this._batching = true;
    this._batchedChanges = [];

    try {
      fn();
    } finally {
      this._batching = false;
      const changes = this._batchedChanges;
      this._batchedChanges = [];

      if (changes.length > 0) {
        let hasRenderableChange = false;

        for (const { property, oldValue, newValue, shouldRender, source } of changes) {
          // Drop net no-ops (A → B → A within the same batch) so watchers
          // and didChange never observe a change that ultimately didn't happen.
          if (oldValue === newValue) {
            continue;
          }

          if (shouldRender) {
            hasRenderableChange = true;
          }

          if (typeof Symbol.metadata !== 'undefined') {
            const meta = ((this.constructor as any)[Symbol.metadata]) as Record<symbol, unknown> | undefined;
            const entries = meta?.[WATCH_HANDLERS] as Array<{ property: string; methodName: string }> | undefined;

            if (entries) {
              for (const entry of entries) {
                if (entry.property === property) {
                  const method = (this as any)[entry.methodName];

                  if (typeof method === 'function') {
                    method.call(this, newValue, oldValue);
                  }
                }
              }
            }
          }

          this.didChange(property, oldValue, newValue, source);
        }

        // Only queue a render if at least one flushed change was actually
        // render-eligible — `@State({ render: false })` fields skip it. We gate
        // on `_initRenderDone` too (matching the per-field setters) so a batch
        // run during `willMount` doesn't paint before the initial render lands.
        if (hasRenderableChange && this._initRenderDone && this._connected) {
          this._queueRender();
        }
      }
    }
  }

  /*
   * =========================
   * Rendering
   * =========================
   */

  /**
   * Schedules a render on the microtask queue. Multiple calls in the same
   * tick coalesce into one render, and errors inside the render surface
   * through the registry error handler (or console as a fallback).
   *
   * @internal
   */
  protected _queueRender(): void {
    if (this._renderQueued || !this._connected) {
      return;
    }

    this._renderQueued = true;

    queueMicrotask(() => {
      this._renderQueued = false;

      if (this._connected) {
        this._render().catch((error: Error) => {
          const tag = (this.constructor as typeof Component).tag;

          if (Component._onError) {
            Component._onError(error, this, tag, 'render');
          } else {
            const locator = this.id ? `#${this.id}` : this.className ? `.${this.className.split(/\s+/).join('.')}` : '';
            console.error(`[Pandora] Unhandled render error in <${tag}${locator}>:`, error, this);
          }
        });
      }
    });
  }

  /**
   * Renders the component immediately, skipping microtask batching.
   *
   * Normally you don't need this — property changes schedule a render on
   * the microtask queue automatically. Reach for `forceRender()` when you
   * need the DOM to reflect the latest state right now, for example before
   * measuring an element or taking a screenshot in a test.
   *
   * @returns A promise that resolves once the render (including async
   * `render()` returns and `didRender()`) has completed.
   *
   * @example
   * this.count = 42;
   * await this.forceRender();
   * // the counter has the new value painted at this point
   */
  forceRender(): Promise<void> {
    return this._render();
  }

  /**
   * Produces the markup for this component.
   *
   * Override this in your subclass. You can return a lit-html `TemplateResult`
   * (from the `html` tagged template), a plain HTML string, `lit-html`'s
   * `nothing` sentinel to render no content, or an empty string `''` to clear
   * the host. Returning nothing (the default) leaves any HTML-defined
   * children untouched, which is what container components rely on.
   *
   * Pandora calls this for you on mount and whenever a reactive property
   * changes — you rarely invoke it yourself. The return may be synchronous
   * or a promise.
   *
   * @returns The markup to render, or `void` to preserve existing content.
   *
   * @example
   * import { html } from '@aegis-framework/pandora';
   *
   * class MyGreeting extends Component {
   *   @State() name = 'friend';
   *
   *   render() {
   *     return html`<p>Hello, ${this.name}.</p>`;
   *   }
   * }
   */
  render(): TemplateValue | Promise<TemplateValue> {
    // Default behavior is a no-op: container components that don't override
    // render() keep their HTML-defined children intact. Returning '' is the
    // explicit way to clear the host.
  }

  /**
   * Applies the markup of a string render. Override it to show the markup
   * yourself, for example by updating the elements already on the page
   * instead of replacing them, and return `true`: Pandora then leaves the
   * DOM to you. Return nothing (or `false`) and Pandora applies it as usual,
   * replacing the component's content with it.
   *
   * Pandora calls it on every render whose result is a string, after the
   * render middleware (`Registry.use('render', ...)`) has shaped it. What
   * comes after the markup is applied runs either way: the focus and scroll
   * positions come back (with `keepFocusAndScroll`), `@Listen` bindings
   * aimed at elements inside the component are attached again, and
   * `didRender()` runs. lit-html templates don't come here: they update the
   * elements they drew already.
   *
   * The markup is trimmed, and an empty string asks for empty content. A
   * component that applies the markup itself also does what Pandora would
   * do with it: put `slotContent` where the markup has a `<slot>` (or after
   * it), and write to the shadow root in a `ShadowComponent`. When the
   * previous render was an `` html`` `` template, Pandora has emptied the
   * content before this runs.
   *
   * @param markup - What `render()` returned, after the render middleware.
   * @returns `true` when the component applied the markup itself.
   *
   * @example
   * class ScoreBoard extends Component {
   *   @State() score = 0;
   *
   *   render() {
   *     return `<output class="score">${this.score}</output>`;
   *   }
   *
   *   // Update the number in the element on the page, so a screen reader
   *   // following it isn't handed a new element on every point.
   *   protected override applyRender(markup: string): boolean {
   *     const output = this.query('.score');
   *
   *     if (output === null) {
   *       return false;
   *     }
   *
   *     output.textContent = String(this.score);
   *     return true;
   *   }
   * }
   */
  protected applyRender(markup: string): boolean | void {
    // Default: Pandora applies the markup (see _applyStringRender()).
  }

  /**
   * Whether the element keeps its children when it comes back to the page.
   *
   * Pandora renders an element again on each connection after the first
   * (moving an element is removing it and connecting it again), to show what
   * changed while it was away. A string render replaces every child with
   * fresh markup, so what the children held beyond that markup is lost:
   * elements the component added by hand, text typed into a field, a scroll
   * position, a video that was playing. Return `true` and that render
   * doesn't happen: `render()` isn't called and the children stay as they
   * are. Pandora still attaches the `@Listen` bindings and runs
   * `didRender()`, then `didReconnect()`, where the component can show what
   * changed while it was away.
   *
   * Pandora asks on each reconnection, after `willMount()`. Every other
   * render is applied as usual: the first connection's, one a state change
   * queues and a `forceRender()`, even during `didReconnect()`.
   *
   * @returns `true` to keep the children; `false` (the default) to render.
   *
   * @example
   * class ChatLog extends Component {
   *   render() {
   *     return '<ol class="chat-log__messages"></ol>';
   *   }
   *
   *   addMessage(text: string) {
   *     const item = document.createElement('li');
   *     item.textContent = text;
   *     this.query('.chat-log__messages')?.append(item);
   *   }
   *
   *   // The messages were added by hand: a move keeps them, as long as
   *   // the list is still there.
   *   protected override keepChildrenOnReconnect(): boolean {
   *     return this.query('.chat-log__messages') !== null;
   *   }
   * }
   */
  protected keepChildrenOnReconnect(): boolean {
    return false;
  }

  /**
   * Forgets what the component's renders drew, so the next render draws
   * everything anew.
   *
   * It empties the content (the shadow root in a `ShadowComponent`) and
   * lit-html's record of what it drew there. An `` html`` `` render updates
   * the elements it drew in place and leaves alone what other code added
   * among them; call this when the component should start over instead, for
   * example when it comes back to the page to show something else. The
   * next string render starts over too: `applyRender()` finds nothing to
   * update, and Pandora writes the markup, with `slotContent`.
   *
   * `@Listen` bindings aimed at elements inside the component (a `target`
   * selector) come off the removed elements at once, and the next render
   * attaches them to the new ones; those on the host, `window` or
   * `document` stay.
   *
   * It doesn't render: the next render does, whatever runs it. Called in
   * `willMount()`, it starts that connection's render over. Pandora still
   * asks `keepChildrenOnReconnect()` afterwards, so one that looks for an
   * element of the content (as it should) finds it gone and lets the render
   * run; one that always returns `true` would keep the empty content. A
   * component whose `render()` returns nothing has nothing to draw again
   * and stays empty.
   *
   * @example
   * class GameStage extends Component {
   *   gameEndedWhileAway = false;
   *
   *   render() {
   *     return html`<div class="stage">${this.scene}</div>`;
   *   }
   *
   *   // Back on the page after its game ended: what the story added to the
   *   // stage belongs to that game, so the stage is drawn anew.
   *   async willMount() {
   *     if (!this.isFirstMount && this.gameEndedWhileAway) {
   *       this.resetRender();
   *     }
   *   }
   * }
   */
  protected resetRender(): void {
    this._resetRenderRoot();
    this._lastRenderType = undefined;
    this._scrolledElements.clear();

    // The elements selector-targeted @Listen bindings were on are gone: take
    // the bindings off them now, as no render may come for a while. The next
    // render attaches them to the new elements (once), and the host, window
    // and document bindings stay.
    this._detachDynamicListeners();
  }

  /**
   * Applies a lit-html template result to the host. We clear and stamp the
   * `data-lit-rendered` marker on first use so pre-existing children don't
   * interfere with lit's reconciliation, then delegate to `litRender`.
   *
   * @internal
   */
  protected _applyLitRender(result: TemplateResult | typeof nothing): void {
    if (!this.hasAttribute('data-lit-rendered')) {
      this.innerHTML = '';
      this.setAttribute('data-lit-rendered', '');
    }

    litRender(result, this, { host: this });
  }

  /**
   * Applies a string render result. Honours `<slot>` as the injection point
   * when one is present, otherwise sets `innerHTML` directly and re-appends
   * the captured `slotContent` if the new markup didn't already include it.
   *
   * @internal
   */
  protected _applyStringRender(html: string): void {
    // An empty string is an explicit "clear content" request.
    if (html === '') {
      this.innerHTML = '';
      return;
    }

    const template = document.createElement('template');
    template.innerHTML = html;

    const slot = template.content.querySelector('slot');

    if (slot !== null) {
      const content = document.createElement('template');
      content.innerHTML = this._children;
      slot.replaceWith(content.content);
      this.innerHTML = '';
      this.appendChild(template.content);
    } else {
      this.innerHTML = html;

      if (this._children !== '' && html.indexOf(this._children) === -1) {
        this.innerHTML += this._children;
      }
    }
  }

  /**
   * Resets the render root so the other renderer can take over cleanly when a
   * component switches between string and lit-html output. A string render
   * overwrites `innerHTML`, destroying the marker nodes lit-html tracks; its
   * leftover cached part would then throw on the next lit render. We clear the
   * host, drop the `data-lit-rendered` marker, and delete lit-html's cached
   * root part (`_$litPart$`) so the next lit render re-initializes instead of
   * reusing stale markers. `ShadowComponent` overrides this for its root.
   *
   * @internal
   */
  protected _resetRenderRoot(): void {
    this.innerHTML = '';
    this.removeAttribute('data-lit-rendered');
    delete (this as unknown as Record<string, unknown>)['_$litPart$'];
  }

  /**
   * Runs a single render cycle: resolves the template, applies middleware,
   * writes to the DOM (a string through `applyRender()` first), and
   * re-attaches `@Listen` handlers. Bumps `_renderId`
   * up front so any concurrent render that awaited through ours detects it
   * has been superseded and bails before touching the DOM.
   *
   * @internal
   */
  protected async _render(): Promise<void> {
    type RenderResult = TemplateValue;

    const renderId = ++this._renderId;
    const ctor = this.constructor as typeof Component;

    let renderFn: () => RenderResult | Promise<RenderResult> = this.render;

    if (ctor._template !== undefined) {
      renderFn = () => {
        if (typeof ctor._template === 'function') {
          return ctor._template.call(this, this);
        }

        return ctor._template as string;
      };
    }

    let result = await callAsync(renderFn, this);

    // A newer render started while we were awaiting; let it win.
    if (renderId !== this._renderId) {
      return;
    }

    // void / null means "don't touch the DOM" (container components rely on
    // this to preserve their HTML-defined children), but we still re-bind
    // @Listen handlers and run didRender so consumers see consistent hooks.
    if (result === undefined || result === null) {
      this._syncListenersAfterRender();
      await callAsync(this.didRender, this);
      return;
    }

    const renderType: 'string' | 'lit' = isTemplateResult(result) || result === nothing ? 'lit' : 'string';

    if (Component._hasMiddleware?.('render') && Component._applyMiddleware) {
      result = Component._applyMiddleware('render', this, result, renderType) as RenderResult;
    }

    // Re-derive the kind after middleware, which may have swapped a string for
    // a TemplateResult (or vice versa), then drive both the mode-switch reset
    // and the apply branch off the same decision.
    const isLit = isTemplateResult(result) || result === nothing;
    const appliedType: 'string' | 'lit' = isLit ? 'lit' : 'string';

    if (!isLit && typeof result !== 'string') {
      const kind = Array.isArray(result) ? 'an array' : `a ${typeof result}`;

      throw new TypeError(
        `[Pandora] <${ctor.tag}>'s render() returned ${kind}. Return a string, an html\`\` template, \`nothing\` `
        + '(to clear the content) or undefined (to leave it as it is). To render a list, put it in a template: html`${items}`.',
      );
    }

    // A string render replaces every element, so note the focus and scroll
    // positions first (before a renderer switch wipes the root, too).
    const restoreFocusAndScroll = !isLit && ctor.keepFocusAndScroll
      ? keepFocusAndScroll(this._renderRoot(), this._scrolledElements)
      : null;

    // A switch between string and lit output leaves the previous renderer's
    // bookkeeping dangling, so wipe the root before the new renderer writes.
    if (this._lastRenderType !== undefined && this._lastRenderType !== appliedType) {
      this._resetRenderRoot();
    }

    if (isLit) {
      this._applyLitRender(result as TemplateResult | typeof nothing);
    } else {
      const markup = (result as string).trim();

      // The component may show the markup itself (in place, say); when it
      // doesn't, it replaces the content.
      if (this.applyRender(markup) !== true) {
        this._applyStringRender(markup);
      }

      restoreFocusAndScroll?.();
    }

    this._lastRenderType = appliedType;

    // Refresh @Listen handlers after the render: selector-targeted listeners
    // may have pointed at nodes this render replaced, so they're re-resolved,
    // while host/window/document listeners (and fired one-shots) stay put.
    this._syncListenersAfterRender();

    await callAsync(this.didRender, this);
  }

  /**
   * Stands in for the render of a reconnection whose component keeps its
   * children (`keepChildrenOnReconnect()`): the DOM stays as it is, a render
   * still under way from before the move is superseded (as the reconnection's
   * own render would supersede it), and the `@Listen` bindings and
   * `didRender()` run as after a render that leaves the DOM alone.
   *
   * @internal
   */
  protected async _keepChildren(): Promise<void> {
    this._renderId++;
    this._syncListenersAfterRender();

    await callAsync(this.didRender, this);
  }

  /*
   * =========================
   * Styles
   * =========================
   */

  /**
   * Applies styles to the component via an adopted stylesheet.
   *
   * Pass a `Style` object to describe your rules declaratively, or a raw
   * CSS string if you already have text. By default the styles are merged
   * with anything previously applied to the component; pass `reset: true`
   * to replace the stylesheet instead. The stylesheet is shared across
   * every instance of the tag, so setting it once styles them all.
   *
   * @param style - A `Style` object or a CSS string.
   * @param reset - When `true`, replace the existing styles instead of
   * merging on top.
   * @returns The current object-form style after the update (useful when
   * you want to read back the merged state).
   *
   * @example
   * class ThemeToggle extends Component {
   *   async didMount() {
   *     this.setStyle({
   *       ':host': { display: 'inline-block', cursor: 'pointer' },
   *       'button': { padding: '0.5rem 1rem' }
   *     });
   *   }
   * }
   *
   * // Or with a raw CSS string:
   * this.setStyle(':host { color: rebeccapurple; }');
   */
  setStyle(style: Style | string, reset: boolean = false): Style {
    const staticComponent = this.constructor as typeof Component;

    if (!staticComponent._styleSheet) {
      staticComponent._styleSheet = new CSSStyleSheet();
    }

    let cssText = '';

    if (typeof style === 'object') {
      if (!Object.hasOwn(staticComponent, '_sharedStyle')) {
        staticComponent._sharedStyle = {};
      }

      if (!reset) {
        staticComponent._sharedStyle = { ...staticComponent._sharedStyle, ...style };
      } else {
        staticComponent._sharedStyle = { ...style };
      }

      this._style = staticComponent._sharedStyle;
      cssText = deserializeCSS(staticComponent._sharedStyle, staticComponent.tag);
    } else if (typeof style === 'string') {
      if (!reset) {
        const existingRules = Array.from(staticComponent._styleSheet.cssRules || [])
          .map((rule) => rule.cssText)
          .join('\n');

        cssText = existingRules + '\n' + style;
      } else {
        cssText = style;
        staticComponent._sharedStyle = {};
        this._style = {};
      }
    }

    staticComponent._styleSheet.replaceSync(cssText);

    if (!document.adoptedStyleSheets.includes(staticComponent._styleSheet)) {
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, staticComponent._styleSheet];
    }

    return staticComponent._sharedStyle;
  }

  /*
   * =========================
   * Event Helpers
   * =========================
   */

  /**
   * Attaches an event listener to the component.
   *
   * A thin, chainable wrapper around `addEventListener` scoped to the host
   * element. Prefer the `@Listen` decorator for anything that should live
   * for the lifetime of the component — `on()` is handy for one-offs and
   * for ad-hoc wiring from outside the class.
   *
   * @param event - The event name to listen for.
   * @param callback - The handler to run when the event fires.
   * @param options - Standard `addEventListener` options.
   * @returns The component, for chaining.
   *
   * @example
   * const button = document.querySelector('my-button');
   * button.on('click', () => console.log('clicked'));
   */
  on<K extends keyof HTMLElementEventMap>(
    event: K,
    callback: (this: this, ev: HTMLElementEventMap[K]) => any,
    options?: boolean | AddEventListenerOptions
  ): this;

  on(event: string, callback: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): this;

  on(event: string, callback: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): this {
    this.addEventListener(event, callback, options);
    return this;
  }

  /**
   * Removes a previously attached event listener from the component.
   *
   * Pass the same event name, callback reference, and options you used in
   * `on()` / `once()` — the underlying `removeEventListener` only matches
   * exact triples.
   *
   * @param event - The event name.
   * @param callback - The handler reference to remove.
   * @param options - The options the listener was registered with.
   * @returns The component, for chaining.
   *
   * @example
   * const onClick = () => console.log('clicked');
   * button.on('click', onClick);
   * // later...
   * button.off('click', onClick);
   */
  off<K extends keyof HTMLElementEventMap>(
    event: K,
    callback: (this: this, ev: HTMLElementEventMap[K]) => any,
    options?: boolean | EventListenerOptions
  ): this;

  off(event: string, callback: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions): this;

  off(event: string, callback: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions): this {
    this.removeEventListener(event, callback, options);
    return this;
  }

  /**
   * Attaches a one-shot event listener to the component.
   *
   * Like `on()`, but the listener is automatically removed after it fires
   * once. Useful for reacting to things like the first click or the next
   * transition end.
   *
   * @param event - The event name to listen for.
   * @param callback - The handler to run the first time the event fires.
   * @param options - Standard `addEventListener` options; `once` is forced
   * to `true`.
   * @returns The component, for chaining.
   *
   * @example
   * modal.once('animationend', () => modal.remove());
   */
  once<K extends keyof HTMLElementEventMap>(
    event: K,
    callback: (this: this, ev: HTMLElementEventMap[K]) => any,
    options?: boolean | AddEventListenerOptions
  ): this;

  once(event: string, callback: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): this;

  once(event: string, callback: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): this {
    const opts = typeof options === 'boolean' ? { capture: options, once: true } : { ...options, once: true };
    this.addEventListener(event, callback, opts);
    return this;
  }

  /**
   * Dispatches a `CustomEvent` from the component.
   *
   * By default the event bubbles up through the DOM, is composed (so it
   * crosses shadow-root boundaries), and is cancellable. Pass any of those
   * as `options` to override them. Anything you put in `detail` is
   * delivered to listeners as `event.detail`.
   *
   * @param event - The event name.
   * @param detail - The payload to attach to `event.detail`.
   * @param options - Overrides for `bubbles`, `cancelable`, `composed`, etc.
   * @returns `false` if a listener called `preventDefault()`, otherwise
   * `true`.
   *
   * @example
   * class MyButton extends Component {
   *   @Listen('click')
   *   onClick() {
   *     this.emit('button-pressed', { id: this.id, at: Date.now() });
   *   }
   * }
   *
   * // parent listens:
   * myButton.on('button-pressed', (e) => console.log(e.detail.id));
   */
  emit<T = unknown>(event: string, detail?: T, options?: Omit<CustomEventInit<T>, 'detail'>): boolean {
    const customEvent = new CustomEvent(event, {
      detail,
      bubbles: true,
      cancelable: true,
      composed: true,
      ...options,
    });

    return this.dispatchEvent(customEvent);
  }

  /*
   * =========================
   * Query Helpers
   * =========================
   */

  /**
   * Finds the first descendant matching the given CSS selector.
   *
   * A shortcut for `querySelector` scoped to the component's own subtree.
   * Handy inside `didMount()` or `didRender()` when you need to grab a
   * rendered element. Subclasses like `ShadowComponent` scope the search
   * to the shadow root instead.
   *
   * @param selector - Any valid CSS selector.
   * @returns The first matching element, or `null` if nothing matched.
   *
   * @example
   * async didMount() {
   *   this.query('input')?.focus();
   * }
   */
  query<E extends Element = Element>(selector: string): E | null {
    return this.querySelector<E>(selector);
  }

  /**
   * Finds every descendant matching the given CSS selector.
   *
   * A shortcut for `querySelectorAll` scoped to the component's own
   * subtree. Subclasses like `ShadowComponent` scope the search to the
   * shadow root instead.
   *
   * @param selector - Any valid CSS selector.
   * @returns A `NodeList` of matching elements (possibly empty).
   *
   * @example
   * for (const item of this.queryAll('li.item')) {
   *   item.classList.add('ready');
   * }
   */
  queryAll<E extends Element = Element>(selector: string): NodeListOf<E> {
    return this.querySelectorAll<E>(selector);
  }

  /*
   * =========================
   * Ready Callback
   * =========================
   */

  /**
   * Queue of callbacks registered through `ready()` before the component
   * finished its first mount. Drained in order once `_isReady` flips to
   * `true`, then discarded.
   *
   * @internal
   */
  private _readyCallbacks?: Array<() => void>;

  /**
   * Queues a callback to run once the component has finished its first
   * mount and initial render.
   *
   * If the component is already ready, the callback runs on the next
   * microtask. If not, it's queued and fired in order after `didMount()`
   * and the first render. Typical use is deferring DOM work that depends on
   * the rendered markup — focusing an input, measuring size, wiring up a
   * library.
   *
   * @param callback - The function to run when the component is ready.
   *
   * @example
   * class UserAvatar extends Component {
   *   render() {
   *     return html`<input name="handle" />`;
   *   }
   *
   *   constructor() {
   *     super();
   *     this.ready(() => this.query('input')?.focus());
   *   }
   * }
   */
  ready(callback: () => void): void {
    if (this._isReady) {
      queueMicrotask(callback);
    } else {
      this._readyCallbacks ??= [];
      this._readyCallbacks.push(callback);
    }
  }

  /*
   * =========================
   * Lifecycle
   * =========================
   */

  /**
   * Runs just before the component's first render.
   *
   * Override this to do async setup that should finish before users see
   * anything — fetch data, load a dependency, subscribe to a store. The
   * render is awaited on your returned promise, so returning a pending
   * fetch will delay the first paint.
   *
   * @example
   * async willMount() {
   *   this.data = await fetch('/api/profile').then(r => r.json());
   * }
   */
  public willMount(): void | Promise<void> {}

  /**
   * Runs after the component's first mount completes.
   *
   * By this point the initial render has happened, `isReady` is `true`,
   * and the component is in the DOM. Use it for post-render setup that
   * needs to inspect the rendered markup, or for things you only want to
   * do on the very first connection (use `isFirstMount` if you override
   * `didReconnect` too).
   *
   * @example
   * async didMount() {
   *   this.query('input')?.focus();
   * }
   */
  public didMount(): void | Promise<void> {}

  /**
   * Runs after every render cycle.
   *
   * Fires on the initial mount render, on re-renders triggered by
   * reactive state changes, and on every `forceRender()` call. Use it
   * to grab references to freshly rendered elements or to re-apply
   * imperative setup — `didMount()` only runs once, while this runs
   * each time the DOM content is replaced.
   *
   * @example
   * async didRender() {
   *   this._chart?.destroy();
   *   this._chart = createChart(this.query('canvas'));
   * }
   */
  public didRender(): void | Promise<void> {}

  /**
   * Runs when the component is re-attached to the DOM after being
   * disconnected.
   *
   * This is the counterpart to `didMount()` for the second and later
   * connection. Use it to re-subscribe to streams or re-start timers
   * that you shut down in `willUnmount()` / `didUnmount()`.
   *
   * @example
   * async didReconnect() {
   *   this._timer = setInterval(() => this.tick(), 1000);
   * }
   */
  public didReconnect(): void | Promise<void> {}

  /**
   * Runs just before the component is removed from the DOM.
   *
   * Override to tear down anything that can't wait: cancel pending
   * fetches, clear timers, close sockets. The returned promise is
   * awaited before `didUnmount()` runs.
   *
   * @example
   * async willUnmount() {
   *   this._abort.abort();
   * }
   */
  public willUnmount(): void | Promise<void> {}

  /**
   * Runs after the component has been removed from the DOM.
   *
   * By this point the element is no longer in the document. Use it for
   * final cleanup — releasing references, logging, telemetry.
   *
   * @example
   * async didUnmount() {
   *   analytics.track('card-removed', { id: this.id });
   * }
   */
  public didUnmount(): void | Promise<void> {}

  /**
   * Runs every time one of the component's reactive fields changes.
   *
   * Override this for a single place to observe state changes across all
   * `@State`, `@Attribute`, `@Property`, and `@Subscribe` fields. It fires
   * synchronously in the setter, after any matching `@Watch` callbacks and
   * before the queued render. Great for logging, audit trails, analytics,
   * or cross-cutting validation.
   *
   * @param property - The name of the field that changed.
   * @param oldValue - The previous value.
   * @param newValue - The new value.
   * @param source - A short label describing where the change came from,
   * such as `'state'`, `'prop'`, `'prop-attribute'`, `'property'`,
   * `'consumer'`, or `'reactive'`.
   *
   * @example
   * class MyCounter extends Component {
   *   @State() count = 0;
   *
   *   didChange(property, oldValue, newValue, source) {
   *     console.log(`[${source}] ${property}: ${oldValue} -> ${newValue}`);
   *   }
   * }
   */
  public didChange(_property: string, _oldValue: unknown, _newValue: unknown, _source?: string): void {}

  /**
   * Adds the instance to its class's `connectedInstances()`.
   *
   * @internal
   */
  private _countAsConnected(): void {
    const componentClass = this.constructor;
    let instances = CONNECTED_INSTANCES.get(componentClass);

    if (instances === undefined) {
      instances = new Set();
      CONNECTED_INSTANCES.set(componentClass, instances);
    }

    instances.add(this);
    this._connectedAs = componentClass;
  }

  /**
   * Removes the instance from the `connectedInstances()` it was added to,
   * even if `evolve()` has changed its class since.
   *
   * @internal
   */
  private _stopCountingAsConnected(): void {
    if (this._connectedAs !== undefined) {
      CONNECTED_INSTANCES.get(this._connectedAs)?.delete(this);
      this._connectedAs = undefined;
    }
  }

  /**
   * The standard custom-elements hook Pandora uses to drive mounting.
   *
   * Pandora runs `@Subscribe` activation, picks up `@Style` metadata, calls
   * `willMount()`, performs the first render, then calls either
   * `didMount()` (on the first connection) or `didReconnect()` (on a later
   * one), and finally fires any pending `ready()` callbacks. Subclasses
   * normally reach for `willMount()`, `didMount()`, or `ready()` instead of
   * overriding this. If you do override it, call `super.connectedCallback()`
   * so the lifecycle keeps working.
   *
   * When the element leaves the page before its mount finished, the mount
   * stops at its next step: no render after a `willMount()` that was still
   * running, no `didMount()` or `didReconnect()` after a render that was,
   * and the element isn't made ready (no `ready()` callbacks, no
   * `pandora:ready`). The next connection mounts it, with `didMount()` if
   * the first mount never got that far. A connection that begins while an
   * earlier one's `didMount()` still runs runs `didReconnect()`: `didMount()`
   * is called once.
   *
   * @example
   * async connectedCallback() {
   *   await super.connectedCallback();
   *   // extra work that needs to run after the standard mount
   * }
   */
  async connectedCallback(): Promise<void> {
    const ctor = this.constructor as typeof Component;
    const tag = ctor.tag;
    const connection = ++this._connectionId;

    // Whether the element left the page (and maybe came back) since this
    // connection began: then this connection stops, and the next one mounts.
    const ended = (): boolean => connection !== this._connectionId;

    try {
      this._connected = true;
      this._countAsConnected();
      this.dataset.component = tag;

      // If `Registry.evolve()` swapped the implementation for this tag after
      // `customElements.define()` ran, reapply it to this instance before any
      // lifecycle code runs — that way evolved behavior lands on fresh
      // instances without requiring re-creation.
      Component._applyCurrentImplementation?.(this, tag);

      // Activate `@Subscribe` handlers from class metadata. This has to live
      // on the prototype method (here), not a shadow on the instance, because
      // the browser only calls prototype-defined custom element lifecycle
      // callbacks.
      if (typeof Symbol.metadata !== 'undefined') {
        const meta = (this.constructor as unknown as Record<symbol, unknown>)[Symbol.metadata] as Record<symbol, unknown> | undefined;
        const handlers = meta?.[SUBSCRIBE_HANDLERS] as SubscribeHandler[] | undefined;

        if (handlers) {
          for (const handler of handlers) {
            Component._activateSubscription(this, handler);
          }
        }
      }

      // A connection that begins while an earlier one's didMount() still
      // runs (a move during an async didMount()) is a reconnection.
      const firstMount = !this._didMountStarted;

      if (!firstMount) {
        this._hasBeenMounted = true;
      }

      // Only on the first connection: a first mount that ended early may
      // have rendered over the markup the page wrote.
      if (!this._hasBeenConnected) {
        this._hasBeenConnected = true;
        this._children = this.innerHTML.trim();
        this._assignValuesBeforeUpgrade();
      }

      // Attribute defaults that couldn't be written while the element was
      // constructed (see writePendingAttributes()).
      writePendingAttributes(this);

      // Pick up an HTML `<template id="...">` matching our tag on first mount
      // so consumers can author templates declaratively without touching JS.
      if (firstMount && ctor._template === undefined) {
        const tpl = document.querySelector(`template#${tag}`);

        if (tpl) {
          ctor._template = tpl.innerHTML;
        }
      }

      // Apply `@Style` metadata once per class, not once per instance. The
      // stylesheet is shared across every instance of the tag, so reapplying it
      // with `reset: true` on each new instance's first mount would wipe any
      // runtime `setStyle()` merges made by earlier instances. The own-property
      // guard makes sure only the very first instance seeds the shared sheet.
      if (firstMount && typeof Symbol.metadata !== 'undefined' && !Object.hasOwn(ctor, '_styleMetaApplied')) {
        const meta = (ctor as any)[Symbol.metadata];
        const styleData = meta?.[STYLE_METADATA];

        if (styleData) {
          (ctor as unknown as { _styleMetaApplied: boolean })._styleMetaApplied = true;
          this.setStyle(styleData as Style | string, true);
        }
      }

      await this.willMount();

      if (ended()) {
        return;
      }

      // A component that keeps its children on a reconnection isn't
      // rendered again (see keepChildrenOnReconnect()).
      if (firstMount || !this.keepChildrenOnReconnect()) {
        await this._render();
      } else {
        await this._keepChildren();
      }

      if (ended()) {
        return;
      }

      // Flip the init-render gate now that the first render has landed. From
      // here on, reactive writes in `didMount` / `didReconnect` and beyond
      // are allowed to queue renders; field-initializer writes that ran
      // during construction already happened before this point and so don't.
      this._initRenderDone = true;

      if (firstMount) {
        this._didMountStarted = true;
        await this.didMount();
      } else {
        // On reconnect we deliberately call `didReconnect` instead of
        // `didMount` so consumers can separate first-time setup from
        // re-attachment behavior.
        await this.didReconnect();
      }

      // We set `_hasBeenMounted` after `didMount` finishes so that
      // `isFirstMount` remains `true` for the entire duration of that hook.
      this._hasBeenMounted = true;

      // Left during didMount() or didReconnect(): it has mounted, so the
      // next connection runs didReconnect(), but it isn't ready off the page.
      if (ended()) {
        return;
      }

      this._isReady = true;

      if (this._readyCallbacks) {
        for (const callback of this._readyCallbacks) {
          callback();
        }

        this._readyCallbacks = undefined;
      }

      Component._onMount?.(this, tag);

      this.emit('pandora:ready', { firstMount, tag }, { bubbles: true, composed: true });
    } catch (error) {
      if (Component._onError) {
        Component._onError(error as Error, this, tag, 'connectedCallback');
      } else {
        throw error;
      }
    }
  }

  /**
   * The standard custom-elements hook Pandora uses to drive unmounting.
   *
   * Pandora flips the component's connected and ready flags to `false`
   * right away, tears down `@Subscribe` subscriptions and `@Listen` handlers,
   * then calls `willUnmount()` and `didUnmount()`. Override the lifecycle
   * methods in preference to this hook; if you do override, remember to call
   * `super.disconnectedCallback()`.
   *
   * @example
   * async disconnectedCallback() {
   *   await super.disconnectedCallback();
   *   this.releaseExternalResource();
   * }
   */
  async disconnectedCallback(): Promise<void> {
    const ctor = this.constructor as typeof Component;
    const tag = ctor.tag;

    // Flip the flags synchronously, before any await. Moving an element in
    // the DOM (re-appending it, or lit-html's `repeat` reordering a list)
    // runs `connectedCallback` right after this hook returns its promise, so
    // flipping them after the awaits below would clobber the reconnect and
    // leave the component unable to queue renders.
    this._connected = false;
    this._isReady = false;
    this._connectionId++;
    this._stopCountingAsConnected();

    try {
      // Fire the lifecycle event before tearing anything down so listeners
      // can still read component state from the handler.
      this.emit('pandora:unmount', { tag }, { bubbles: true, composed: true });

      // Release `@Subscribe` subscriptions so the removed instance stops
      // receiving global-state updates and can be garbage-collected.
      if (typeof Symbol.metadata !== 'undefined') {
        const meta = (ctor as unknown as Record<symbol, unknown>)[Symbol.metadata] as Record<symbol, unknown> | undefined;
        const handlers = meta?.[SUBSCRIBE_HANDLERS] as SubscribeHandler[] | undefined;

        if (handlers) {
          const inst = this as unknown as Record<symbol, unknown>;

          for (const handler of handlers) {
            if (inst[handler.unsubKey]) {
              (inst[handler.unsubKey] as () => void)();
              inst[handler.unsubKey] = undefined;
            }
          }
        }
      }

      this._detachListeners();

      await this.willUnmount();
      await this.didUnmount();

      Component._onUnmount?.(this, tag);
    } catch (error) {
      if (Component._onError) {
        Component._onError(error as Error, this, tag, 'disconnectedCallback');
      } else {
        throw error;
      }
    }
  }

  /**
   * The standard custom-elements hook that tracks attribute changes.
   *
   * Pandora routes attribute updates into the fields you declared with
   * `@Attribute` / `@Property({ attribute })`, parses values for you (so
   * `"42"` arrives as a number, `"true"` as a boolean), fires `@Watch`
   * callbacks and `didChange()`, and schedules a render. Prefer those
   * decorators over overriding this hook — but if you must, call
   * `super.attributeChangedCallback(...)` first so the reactive plumbing
   * still runs.
   *
   * The browser only calls this hook for attributes named in
   * `observedAttributes`. Fields declared with `@Attribute` or
   * `@Property({ attribute: true })` register themselves in that list
   * automatically.
   *
   * @param property - The attribute name that changed.
   * @param oldValue - The previous attribute value, or `null` if unset.
   * @param newValue - The new attribute value, or `null` if removed.
   *
   * @example
   * class MyButton extends Component {
   *   @Attribute() disabled = false;
   *   // Pandora keeps `disabled` in sync with the DOM attribute for you.
   * }
   */
  attributeChangedCallback(property: string, _oldValue: string | null, newValue: string | null): void {
    // Dispatch to `@Attribute` / `@Property({ attribute })` handlers from
    // class metadata. Like `connectedCallback`, this has to sit on the
    // prototype because the browser only consults prototype methods at
    // `define()` time — instance-level shadows would be silently ignored on
    // real `setAttribute()` calls.
    if (typeof Symbol.metadata === 'undefined') {
      return;
    }

    const ctor = this.constructor as typeof Component;
    const meta = (ctor as unknown as Record<symbol, unknown>)[Symbol.metadata] as Record<symbol, unknown> | undefined;
    const handlers = meta?.[ATTR_HANDLERS] as AttrHandler[] | undefined;

    if (!handlers) {
      return;
    }

    const inst = this as unknown as Record<symbol, unknown>;

    for (const handler of handlers) {
      if (handler.attrName !== property) {
        continue;
      }

      // Break the feedback loop: when our own setter reflects a value back
      // to the DOM attribute, the browser calls us here — the `settingKey`
      // flag lets us tell those re-entrant writes apart from user-driven
      // attribute changes and skip them.
      if (inst[handler.settingKey]) {
        continue;
      }

      const parsedNew = newValue !== null ? parseAttributeValue(newValue) : undefined;
      const oldVal = inst[handler.valueKey];

      if (handler.equals(oldVal, parsedNew)) {
        continue;
      }

      inst[handler.valueKey] = parsedNew;

      const watchMeta = meta?.[WATCH_HANDLERS] as Array<{ property: string; methodName: string }> | undefined;

      if (watchMeta) {
        for (const entry of watchMeta) {
          if (entry.property === handler.propertyKey) {
            const method = (this as unknown as Record<string, unknown>)[entry.methodName];

            if (typeof method === 'function') {
              (method as (n: unknown, o: unknown) => void).call(this, parsedNew, oldVal);
            }
          }
        }
      }

      this.didChange(handler.propertyKey, oldVal, parsedNew, 'prop-attribute');

      if (handler.shouldRender && this._initRenderDone && this._connected) {
        this._queueRender();
      }
    }
  }

  /*
   * =========================
   * @Listen Support
   * =========================
   */

  /**
   * The `@Listen` bindings currently wired up on this instance. We track them
   * explicitly so we can remove the exact `(target, event, handler, options)`
   * triples we registered. `dynamic` flags a binding whose target is a CSS
   * selector — a node a render can replace — so only those are re-cycled
   * between renders; `index` ties a binding back to its metadata entry so a
   * one-shot listener can be recorded as consumed.
   *
   * @internal
   */
  private _activeListeners: Array<{ target: EventTarget; event: string; handler: EventListener; options?: boolean | AddEventListenerOptions; dynamic: boolean; index: number }> = [];

  /**
   * Whether the full `@Listen` set has been attached for the current
   * connection. Host, window, and document listeners are attached once per
   * connect and left in place across re-renders; only selector-targeted ones
   * are refreshed. Reset to `false` on disconnect.
   *
   * @internal
   */
  private _listenersAttached: boolean = false;

  /**
   * Indices of `@Listen` entries whose `once` has already fired during the
   * current connection. Consulted before (re-)binding so a one-shot listener
   * is never re-armed by a subsequent re-render. Cleared on disconnect, so a
   * reconnect arms one-shot listeners afresh.
   *
   * @internal
   */
  private _consumedOnceListeners: Set<number> = new Set();

  /**
   * Reads the `@Listen` metadata array for this instance's class, or
   * `undefined` when there are none (or metadata is unavailable).
   *
   * @internal
   */
  protected _listenerMetadata(): Array<{ event: string; methodName: string; options?: { target?: string; delegate?: string; capture?: boolean; passive?: boolean; once?: boolean } }> | undefined {
    if (typeof Symbol.metadata === 'undefined') {
      return undefined;
    }

    const meta = ((this.constructor as any)[Symbol.metadata]) as Record<symbol, unknown> | undefined;
    return meta?.[LISTEN_HANDLERS] as Array<{ event: string; methodName: string; options?: { target?: string; delegate?: string; capture?: boolean; passive?: boolean; once?: boolean } }> | undefined;
  }

  /**
   * Whether a listener targets a CSS selector — an element a render can
   * replace — rather than a stable target (the host, window, or document).
   * Only selector-targeted listeners are re-cycled between renders.
   *
   * @internal
   */
  private static _isDynamicListenerTarget(target?: string): boolean {
    return !!(target && target !== 'self' && target !== 'window' && target !== 'document');
  }

  /**
   * Binds a single `@Listen` entry to its resolved target and records it in
   * `_activeListeners`. Skips one-shot listeners already consumed this
   * connection, listeners whose method is missing, and selector targets not
   * yet in the DOM. Returns whether a binding was attached.
   *
   * @internal
   */
  protected _bindListener(
    listener: { event: string; methodName: string; options?: { target?: string; delegate?: string; capture?: boolean; passive?: boolean; once?: boolean } },
    index: number,
  ): boolean {
    const opts = listener.options;

    // A one-shot listener that already fired this connection must not be
    // re-armed when a later render refreshes the listener set.
    if (opts?.once && this._consumedOnceListeners.has(index)) {
      return false;
    }

    const method = (this as any)[listener.methodName];

    if (typeof method !== 'function') {
      return false;
    }

    const dynamic = Component._isDynamicListenerTarget(opts?.target);
    const resolvedTarget = resolveListenerTarget(this, opts?.target, (s) => this.query(s));

    if (!resolvedTarget) {
      return false;
    }

    const boundHandler = method.bind(this) as EventListener;

    const eventOpts: AddEventListenerOptions = {};

    if (opts?.capture) {
      eventOpts.capture = true;
    }

    if (opts?.passive) {
      eventOpts.passive = true;
    }

    let handler: EventListener;

    if (opts?.delegate) {
      // For delegated listeners we implement `once` ourselves: the native
      // `once` option would fire on the first event to bubble through,
      // regardless of whether it matched the delegate selector. We want
      // "once it actually matches," so we retire the listener — and record it
      // as consumed — after the first matching dispatch. The method gets the
      // matched element as its second argument; findDelegateMatch() looks no
      // further than the element the listener is on.
      const delegateSelector = opts.delegate;
      const shouldOnce = opts?.once;

      handler = ((event: Event) => {
        const match = findDelegateMatch(event, delegateSelector, this);

        if (match) {
          if (shouldOnce) {
            this._consumedOnceListeners.add(index);
            resolvedTarget.removeEventListener(listener.event, handler, eventOpts);
            this._activeListeners = this._activeListeners.filter((l) => l.handler !== handler);
          }

          (boundHandler as (event: Event, matched: Element) => void)(event, match);
        }
      }) as EventListener;
    } else if (opts?.once) {
      // Native one-shot: the browser auto-removes after the first fire, but we
      // wrap it to record the listener as consumed and keep `_activeListeners`
      // accurate so a later re-render won't re-arm it.
      handler = ((event: Event) => {
        this._consumedOnceListeners.add(index);
        this._activeListeners = this._activeListeners.filter((l) => l.handler !== handler);
        boundHandler(event);
      }) as EventListener;

      eventOpts.once = true;
    } else {
      handler = boundHandler;
    }

    resolvedTarget.addEventListener(listener.event, handler, eventOpts);
    this._activeListeners.push({ target: resolvedTarget, event: listener.event, handler, options: eventOpts, dynamic, index });
    return true;
  }

  /**
   * Wires up every `@Listen` binding. Called once per connection (on the first
   * render). Selectors are resolved at attach time, not at decoration time,
   * because the target nodes may only exist after a render has populated the
   * component's subtree.
   *
   * @internal
   */
  protected _attachListeners(): void {
    const listeners = this._listenerMetadata();

    if (!listeners) {
      return;
    }

    listeners.forEach((listener, index) => this._bindListener(listener, index));
  }

  /**
   * Takes the selector-targeted (`dynamic`) bindings off the elements they
   * were attached to, and out of `_activeListeners`. Host, window and
   * document bindings stay, and so does the record of fired one-shots.
   *
   * @internal
   */
  protected _detachDynamicListeners(): void {
    const stable: typeof this._activeListeners = [];

    for (const active of this._activeListeners) {
      if (active.dynamic) {
        active.target.removeEventListener(active.event, active.handler, active.options);
      } else {
        stable.push(active);
      }
    }

    this._activeListeners = stable;
  }

  /**
   * Re-cycles only the selector-targeted (`dynamic`) listeners after a
   * re-render. Their target nodes may have been replaced by the new markup, so
   * we detach the stale bindings and resolve fresh ones — while leaving host,
   * window, and document listeners (and any already-fired one-shots) in place.
   *
   * @internal
   */
  protected _refreshDynamicListeners(): void {
    this._detachDynamicListeners();

    const listeners = this._listenerMetadata();

    if (!listeners) {
      return;
    }

    listeners.forEach((listener, index) => {
      if (Component._isDynamicListenerTarget(listener.options?.target)) {
        this._bindListener(listener, index);
      }
    });
  }

  /**
   * Attaches `@Listen` bindings after a render: the full set on the first
   * render of a connection, and only the selector-targeted ones on later
   * re-renders (whose nodes the render may have replaced). A render that
   * finishes after the element left the page attaches nothing:
   * `disconnectedCallback()` has already taken the bindings down, and the
   * next connection's first render attaches them again.
   *
   * @internal
   */
  protected _syncListenersAfterRender(): void {
    if (!this._connected) {
      return;
    }

    if (this._listenersAttached) {
      this._refreshDynamicListeners();
    } else {
      this._attachListeners();
      this._listenersAttached = true;
    }
  }

  /**
   * Removes every listener currently recorded in `_activeListeners`, clears the
   * tracking array, and resets the per-connection attach state. Called on
   * disconnect so no binding — or consumed-`once` record — outlives the
   * connection.
   *
   * @internal
   */
  protected _detachListeners(): void {
    for (const { target, event, handler, options } of this._activeListeners) {
      target.removeEventListener(event, handler, options);
    }

    this._activeListeners = [];
    this._listenersAttached = false;
    this._consumedOnceListeners.clear();
  }
}

export default Component;
