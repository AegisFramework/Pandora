import type { TemplateResult } from 'lit-html';

import type { CSSObject, DecoratorEffect, DecoratorInstance, ReactiveOptions } from './Types.js';

/** Metadata slot: array of attribute names that `@Attribute` wants observed on the element. @internal */
export const PROP_ATTRIBUTES: unique symbol = Symbol('pandora:propAttributes');

/** Metadata slot: per-instance effect functions to replay when a class is evolved or lazily registered. @internal */
export const DECORATOR_EFFECTS: unique symbol = Symbol('pandora:decoratorEffects');

/** Metadata slot: teardown callbacks attached to an instance so the outgoing class can unwind before an evolve swap. @internal */
export const DECORATOR_TEARDOWNS: unique symbol = Symbol('pandora:decoratorTeardowns');

/** Metadata slot: `@Watch` registrations pairing a watched property name with the handler method name. @internal */
export const WATCH_HANDLERS: unique symbol = Symbol('pandora:watchHandlers');

/** Metadata slot: set of property names declared reactive via `@State`, `@Attribute`, or `@Property` — used to validate `@Watch` targets. @internal */
export const REACTIVE_FIELDS: unique symbol = Symbol('pandora:reactiveFields');

/** Metadata slot: array of `@Listen` registrations describing event name, target resolver, and options. @internal */
export const LISTEN_HANDLERS: unique symbol = Symbol('pandora:listenHandlers');

/** Metadata slot: resolved `@Style` output (stylesheet text and encapsulation hints) attached by the style decorator. @internal */
export const STYLE_METADATA: unique symbol = Symbol('pandora:styleMetadata');

/** Metadata slot: map from observed attribute names to the handlers that sync them into the instance field. @internal */
export const ATTR_HANDLERS: unique symbol = Symbol('pandora:attrHandlers');

/** Metadata slot: per-field `@Subscribe` registrations that wire a store/observable into a property. @internal */
export const SUBSCRIBE_HANDLERS: unique symbol = Symbol('pandora:subscribeHandlers');

/** Instance slot: attribute writes that wait for the element to connect, keyed by attribute name. @internal */
export const PENDING_ATTRIBUTE_WRITES: unique symbol = Symbol('pandora:pendingAttributeWrites');

// Stable symbol registry for `reactive()`. Repeat calls on the same property
// name must reuse the same hidden slot — otherwise reconnecting a field (for
// example, after an evolve) would orphan the previous value behind a fresh
// symbol and the getter would read `undefined`.
const REACTIVE_KEYS = new Map<string, symbol>();

/**
 * Invokes a callback and always returns a Promise, regardless of whether the
 * callback itself is sync or async. Lets hooks that may or may not be
 * declared `async` be awaited uniformly without branching at each call site.
 *
 * @internal
 */
export const callAsync = <T>(callable: (...args: any[]) => T, context: any, ...args: any[]): Promise<T> => {
  try {
    const result = callable.apply(context, args);
    return result instanceof Promise ? result : Promise.resolve(result);
  } catch (e) {
    return Promise.reject(e);
  }
};

/**
 * Duck-types a value as a lit-html `TemplateResult` by looking for its
 * `_$litType$` brand. We avoid `instanceof` so the check survives across
 * realms and when multiple lit-html copies coexist in the same page.
 *
 * @internal
 */
export const isTemplateResult = (value: unknown): value is TemplateResult => {
  return (value !== null && typeof value === 'object' && '_$litType$' in (value as object));
};

/**
 * Flattens a nested `CSSObject` into a CSS string for injection at render
 * time. When `encapsulation` is a tag selector (light-DOM mode), selectors
 * are scoped under it — `:host` maps to the tag, `&`-prefixed rules nest
 * inline, at-rules pass through untouched, and everything else is prefixed.
 *
 * @internal
 */
export const deserializeCSS = (object: CSSObject, encapsulation: string = '', level: number = 0): string => {
  const keys = Object.keys(object);
  let css = '';

  for (const key of keys) {
    const value = object[key];

    if (typeof value === 'object' && value !== null) {
      if (encapsulation && !key.startsWith('@')) {
        if (key.startsWith('&')) {
          css += `${key.replace(/&/g, encapsulation)} {\n`;
        } else if (key === ':host') {
          // In light DOM there is no shadow root, so `:host` is rewritten to
          // the component's tag selector to preserve the same targeting.
          css += `${encapsulation} {\n`;
        } else {
          css += `${encapsulation} ${key} {\n`;
        }
      } else {
        css += `${key} {\n`;
      }

      const properties = Object.keys(value);

      for (const property of properties) {
        css += '\t'.repeat(level);
        const propValue = value[property];

        if (typeof propValue === 'object' && propValue !== null) {
          const temp: CSSObject = {};
          temp[property] = propValue;
          css += deserializeCSS(temp, encapsulation, level + 1);
        } else {
          css += `\t${property}: ${propValue};\n`;
        }
      }

      css += '}\n';
    } else {
      css += '\t'.repeat(level);
      css += `\t${key}: ${value};\n`;
    }
  }

  return css;
};

/**
 * Register a per-instance effect to replay on hot swaps.
 *
 * The Registry runs these effects on live instances when a class is swapped
 * in with `Registry.evolve()` or a `Registry.lazy()` placeholder loads its
 * real implementation, so a custom decorator keeps working across both.
 * Effects do **not** run when an instance is first constructed: install the
 * same behavior from `context.addInitializer` too, as shown below.
 *
 * @param meta - The decorator-context metadata object (`context.metadata`).
 * @param effect - A function that receives the component instance.
 *
 * @example
 * function Logged(_target: undefined, context: ClassFieldDecoratorContext) {
 *   const propertyKey = String(context.name);
 *   const install = (instance: DecoratorInstance) => {
 *     reactive(instance, propertyKey, { onChange: (value) => console.log(propertyKey, value) });
 *   };
 *
 *   // Replayed by evolve() / lazy() on live instances...
 *   addDecoratorEffect(context.metadata, install);
 *   // ...and run for every newly constructed instance.
 *   context.addInitializer(function () {
 *     install(this as DecoratorInstance);
 *   });
 * }
 */
export const addDecoratorEffect = (meta: Record<symbol, unknown>, effect: DecoratorEffect): void => {
  if (!Object.hasOwn(meta, DECORATOR_EFFECTS)) {
    const inherited = meta[DECORATOR_EFFECTS] as DecoratorEffect[] | undefined;
    meta[DECORATOR_EFFECTS] = inherited ? [...inherited] : [];
  }

  (meta[DECORATOR_EFFECTS] as DecoratorEffect[]).push(effect);
};

/**
 * Register a teardown function for a reactive binding on a component instance.
 *
 * The function runs when the component's class is evolved or lazily
 * replaced — letting the incoming implementation tear down subscriptions,
 * observers, or listeners set up by the previous class before new decorator
 * effects install theirs.
 *
 * Teardowns registered via this helper do NOT automatically run on
 * disconnect. If your decorator installs listeners or subscriptions that
 * must unwind on disconnect, remove them from the component's own
 * `willUnmount()` / `didUnmount()` path.
 *
 * @param instance - The component instance to attach the teardown to.
 * @param teardown - A function that releases any resources held by the decorator when the class is evolved or replaced.
 *
 * @example
 * function applyResizeAware(instance: DecoratorInstance) {
 *   const observer = new ResizeObserver(() => {});
 *   observer.observe(instance);
 *   // Runs when the class is evolved or lazily replaced, so the incoming
 *   // implementation can install its own observer cleanly.
 *   addTeardown(instance, () => observer.disconnect());
 * }
 */
export const addTeardown = (instance: DecoratorInstance, teardown: () => void): void => {
  if (!instance[DECORATOR_TEARDOWNS]) {
    instance[DECORATOR_TEARDOWNS] = [];
  }

  (instance[DECORATOR_TEARDOWNS] as (() => void)[]).push(teardown);
};

/**
 * Writes the attributes an element couldn't have while it was constructed.
 * `document.createElement()` throws when a new element already has
 * attributes, so `@Attribute` and `@Property({ attribute })` defaults wait
 * for `connectedCallback`, which calls this before the first render.
 *
 * @internal
 */
export const writePendingAttributes = (instance: object): void => {
  const slots = instance as Record<symbol, unknown>;
  const pending = slots[PENDING_ATTRIBUTE_WRITES] as Map<string, () => void> | undefined;

  if (pending === undefined) {
    return;
  }

  delete slots[PENDING_ATTRIBUTE_WRITES];

  for (const write of pending.values()) {
    write();
  }
};

/**
 * The names of a component class's reactive fields: the ones declared with
 * `@State`, `@Property` or `@Attribute`, inherited ones included. Fields made
 * reactive at runtime with `reactive()` aren't listed, since they belong to
 * an instance, not to the class.
 *
 * Use it to check a class against a contract (does it declare `value`?),
 * to build tooling, or to warn about a name before an instance exists.
 *
 * @param componentClass - A component class, decorated or not.
 * @returns A new set of field names; empty when the class declares none.
 *
 * @example
 * class Counter extends Component {
 *   @State() count = 0;
 *   @Attribute() step = 1;
 * }
 *
 * reactiveFields(Counter); // Set { 'count', 'step' }
 */
export const reactiveFields = (componentClass: abstract new (...args: any[]) => unknown): Set<string> => {
  const metadata = (componentClass as unknown as Record<symbol, Record<symbol, unknown> | undefined>)[Symbol.metadata];
  const fields = metadata?.[REACTIVE_FIELDS] as Set<string> | undefined;

  return new Set(fields ?? []);
};

/**
 * One reactive write recorded while a `batch()` is open.
 *
 * @internal
 */
export interface BatchedChange {
  property: string;
  oldValue: unknown;
  newValue: unknown;
  shouldRender: boolean;
  source: string;
}

/**
 * Records a reactive write made inside `batch()` so its `@Watch` callbacks
 * and `didChange` run once when the batch closes. Repeated writes to the
 * same field collapse into a single first-to-last change. Returns `false`
 * (recording nothing) when the instance isn't batching, so the caller
 * notifies right away instead.
 *
 * @internal
 */
export const recordBatchedChange = (instance: object, change: BatchedChange): boolean => {
  const component = instance as { _batching?: boolean; _batchedChanges?: BatchedChange[] };

  if (!component._batching || !component._batchedChanges) {
    return false;
  }

  const existing = component._batchedChanges.find((recorded) => recorded.property === change.property);

  if (existing) {
    existing.newValue = change.newValue;

    if (change.shouldRender) {
      existing.shouldRender = true;
    }
  } else {
    component._batchedChanges.push({ ...change });
  }

  return true;
};

/**
 * Returns the hidden-slot symbol used to back a reactive field named
 * `propertyKey`, creating it on first use. The symbol is shared across all
 * instances so `reactive()` can be called more than once for the same
 * property without losing its stored value.
 *
 * @internal
 */
const getReactiveKey = (propertyKey: string): symbol => {
  let key = REACTIVE_KEYS.get(propertyKey);

  if (!key) {
    key = Symbol(`__pandora_reactive_${propertyKey}`);
    REACTIVE_KEYS.set(propertyKey, key);
  }

  return key;
};

/**
 * Make a plain field on a component instance reactive at runtime.
 *
 * This is the imperative escape hatch for `@State`: use it when you cannot
 * reach for decorators (for example, in environments without decorator
 * support, or when wiring up a field from a constructor or custom
 * decorator). The field keeps its current value (unless you pass
 * `initialValue`), but writes now trigger `@Watch` handlers, `didChange`,
 * and an auto-rerender unless you opt out. Writes inside `batch()` defer
 * `@Watch` and `didChange` until the batch closes, like decorated fields.
 *
 * @param instance - The component instance that owns the field.
 * @param propertyKey - The field name to make reactive.
 * @param options - Optional initial value, change callback, equality check, or `render: false` to skip auto-rerender.
 *
 * @example
 * // Without decorators: make a plain field reactive from the constructor.
 * class MyCounter extends Component {
 *   count = 0;
 *
 *   constructor() {
 *     super();
 *     reactive(this, 'count'); // keeps the initial 0, re-renders on change
 *   }
 * }
 */
export const reactive = (
  instance: DecoratorInstance,
  propertyKey: string,
  options: ReactiveOptions = {},
): void => {
  const valueKey = getReactiveKey(propertyKey);
  const equals = options.equals ?? ((a: unknown, b: unknown) => a === b);
  const shouldRender = options.render !== false;

  // Safe on repeat calls: if the slot already holds a value (e.g. reconnection after evolve) we leave the user's last write in place.
  if (instance[valueKey] === undefined) {
    if (options.initialValue !== undefined) {
      instance[valueKey] = options.initialValue;
    } else {
      // Rescue the plain field's current value (a class field initializer,
      // say) before the accessor below replaces the data property.
      const ownDescriptor = Object.getOwnPropertyDescriptor(instance, propertyKey);

      if (ownDescriptor && 'value' in ownDescriptor) {
        instance[valueKey] = ownDescriptor.value;
      }
    }
  }

  Object.defineProperty(instance, propertyKey, {
    get() {
      return instance[valueKey];
    },
    set(newVal: unknown) {
      const oldVal = instance[valueKey];

      if (equals(oldVal, newVal)) {
        return;
      }

      instance[valueKey] = newVal;

      if (options.onChange) {
        options.onChange(newVal, oldVal);
      }

      if (recordBatchedChange(instance, { property: propertyKey, oldValue: oldVal, newValue: newVal, shouldRender, source: 'reactive' })) {
        return;
      }

      if (typeof Symbol.metadata !== 'undefined') {
        const meta = ((instance.constructor as any)[Symbol.metadata]) as Record<symbol, unknown> | undefined;
        const entries = meta?.[WATCH_HANDLERS] as Array<{ property: string; methodName: string }> | undefined;

        if (entries) {
          for (const entry of entries) {
            if (entry.property === propertyKey) {
              const method = (instance as any)[entry.methodName];

              if (typeof method === 'function') {
                method.call(instance, newVal, oldVal);
              }
            }
          }
        }
      }

      if (typeof (instance as any).didChange === 'function') {
        (instance as any).didChange(propertyKey, oldVal, newVal, 'reactive');
      }

      if (shouldRender && typeof (instance as any)._queueRender === 'function') {
        (instance as any)._queueRender();
      }
    },
    enumerable: true,
    configurable: true,
  });
};

/**
 * Coerces a raw attribute string into its JavaScript value: `null` becomes
 * `undefined`, the empty string and `"true"` become `true`, `"false"` becomes
 * `false`, numeric strings become numbers, and everything else is passed
 * through as a string. Used when `@Attribute` syncs HTML into a reactive field.
 *
 * @internal
 */
export const parseAttributeValue = (value: string | null): unknown => {
  if (value === null) {
    return undefined;
  }

  if (value === '' || value === 'true') {
    return true;
  }

  if (value === 'false') {
    return false;
  }

  const trimmed = value.trim();

  if (/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const asNumber = Number(trimmed);

    if (Number.isFinite(asNumber)) {
      return asNumber;
    }
  }

  return value;
};

/**
 * Resolves the `target` option of `@Listen` to an actual `EventTarget`. The
 * strings `"window"` and `"document"` map to their globals, `"self"` (or an
 * omitted option) returns the host element, and any other string is treated
 * as a CSS selector. Selectors are routed through the component's own
 * `query()` when provided so they resolve against the host's subtree (light
 * or shadow) rather than the whole document.
 *
 * @internal
 */
export const resolveListenerTarget = (
  host: HTMLElement,
  targetOption?: string,
  query?: (selector: string) => Element | null,
): EventTarget | null => {
  if (targetOption === 'window') {
    return window;
  }

  if (targetOption === 'document') {
    return document;
  }

  if (targetOption && targetOption !== 'self') {
    return query ? query(targetOption) : host.querySelector(targetOption);
  }

  return host;
};

/**
 * Whether an event's path entry is an element (and not a text node, shadow
 * root, document or window). Checked by node type so elements from another
 * realm count too.
 */
const isElement = (target: EventTarget): target is Element => {
  return (target as Node).nodeType === 1;
};

/**
 * Finds the element a delegated `@Listen` handler answers for: the first
 * element on the event's path that matches `selector`, from where the event
 * started up to and including the element the listener is attached to.
 *
 * - **It stops at the listening element.** An ancestor of the component (or
 *   of a `target` element) never matches, even when it fits the selector.
 *   The listening element itself may match, as with `closest()`.
 * - **It sees the component's own shadow root.** A listener on a component's
 *   host looks inside that component's shadow root, where `event.target`
 *   alone would only show the host.
 * - **It doesn't reach into other shadow roots.** Elements inside a nested
 *   component's shadow root belong to that component and are skipped;
 *   children slotted into a shadow root still count.
 *
 * @param event - The event being dispatched, read while it's in flight.
 * @param selector - The `delegate` selector.
 * @param host - The component whose listener this is.
 * @returns The matching element, or `null` when nothing in range matches.
 *
 * @internal
 */
export const findDelegateMatch = (event: Event, selector: string, host: Element): Element | null => {
  const boundary = event.currentTarget;

  if (boundary === null) {
    return null;
  }

  // The trees whose elements belong to this listener: the one the listening
  // element lives in (the document's, for window and document listeners) and,
  // for a listener on the host, the component's own shadow root.
  const listeningTree = typeof (boundary as Node).getRootNode === 'function'
    ? (boundary as Node).getRootNode()
    : (host.ownerDocument ?? document);

  const ownTrees = new Set<Node>([listeningTree]);

  if (boundary === host && host.shadowRoot) {
    ownTrees.add(host.shadowRoot);
  }

  for (const entry of event.composedPath()) {
    if (isElement(entry) && ownTrees.has(entry.getRootNode()) && entry.matches(selector)) {
      return entry;
    }

    if (entry === boundary) {
      break;
    }
  }

  return null;
};
