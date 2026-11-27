/**
 * What a string render keeps from the markup it replaces: the element that
 * had focus and the scroll positions of the elements inside the component.
 *
 * A string render rebuilds the component's content, so every element in it
 * is new and the browser forgets which one had focus and how far each was
 * scrolled. Before the render, Pandora notes how to find each of them again;
 * after it, it finds the new element in the same place and gives it back its
 * focus, text selection and scroll position. lit-html renders update the
 * elements they already have, so they don't need this.
 *
 * An element is found again by its `data-key` attribute, then its `id`, then
 * its position among its parent's children (checked against its tag name).
 * Give elements whose position can change a `data-key`.
 */

/** One step from a parent to a child: the child's position and tag name. */
interface PathStep {
  index: number;
  tagName: string;
}

/** How an element is found again after a render replaced it. */
interface ElementLocator {
  /** A `data-key` or `id` selector, when the element has one. */
  selector: string | null;

  /** The steps from the render root down to the element. */
  path: PathStep[];
}

/** The text selection of a field, to put back after a render. */
interface FieldSelection {
  start: number;
  end: number;
  direction: 'forward' | 'backward' | 'none';
}

/** A scrolled element and how far it was scrolled. */
interface ScrollPosition {
  locator: ElementLocator;
  top: number;
  left: number;
}

const locatorOf = (root: ParentNode, element: Element): ElementLocator | null => {
  const key = element.getAttribute('data-key');
  let selector: string | null = null;

  if (key !== null) {
    selector = `[data-key="${CSS.escape(key)}"]`;
  } else if (element.id !== '') {
    selector = `#${CSS.escape(element.id)}`;
  }

  const path: PathStep[] = [];
  let current: Element = element;

  while (true) {
    const parent = current.parentNode as ParentNode | null;

    if (parent === null) {
      return null;
    }

    path.unshift({ index: Array.prototype.indexOf.call(parent.children, current), tagName: current.tagName });

    if (parent === root) {
      return { selector, path };
    }

    current = parent as Element;
  }
};

const findElement = (root: ParentNode, locator: ElementLocator): Element | null => {
  if (locator.selector !== null) {
    const found = root.querySelector(locator.selector);

    if (found !== null) {
      return found;
    }
  }

  let current: ParentNode = root;

  for (const step of locator.path) {
    const child: Element | undefined = current.children[step.index];

    if (child === undefined || child.tagName !== step.tagName) {
      return null;
    }

    current = child;
  }

  return current === root ? null : current as Element;
};

const selectionOf = (element: Element): FieldSelection | null => {
  if (!(element instanceof HTMLInputElement) && !(element instanceof HTMLTextAreaElement)) {
    return null;
  }

  // Inputs without a text selection (checkboxes, numbers…) report null.
  if (element.selectionStart === null || element.selectionEnd === null) {
    return null;
  }

  return { start: element.selectionStart, end: element.selectionEnd, direction: element.selectionDirection ?? 'none' };
};

const activeElementIn = (root: ParentNode): Element | null => {
  if (root instanceof ShadowRoot) {
    return root.activeElement;
  }

  const active = document.activeElement;

  return active !== null && active !== root && root.contains(active) ? active : null;
};

/**
 * Notes the focused element and the scroll positions inside `root`, and
 * returns a function that restores them once the render has replaced the
 * markup. Focus is only given back when the render took it away, so a render
 * never steals focus from elsewhere on the page.
 *
 * @param root - Where the component renders: the element itself, or its shadow root.
 * @param scrolled - The elements inside `root` that have been scrolled.
 * @returns A function to call right after the render.
 *
 * @internal
 */
export const keepFocusAndScroll = (root: ParentNode, scrolled: Set<Element>): (() => void) => {
  const active = activeElementIn(root);
  const focusLocator = active === null ? null : locatorOf(root, active);
  const selection = active === null ? null : selectionOf(active);
  const positions: ScrollPosition[] = [];

  for (const element of scrolled) {
    scrolled.delete(element);

    if (!root.contains(element) || (element.scrollTop === 0 && element.scrollLeft === 0)) {
      continue;
    }

    const locator = locatorOf(root, element);

    if (locator !== null) {
      positions.push({ locator, top: element.scrollTop, left: element.scrollLeft });
    }
  }

  return () => {
    for (const { locator, top, left } of positions) {
      const element = findElement(root, locator);

      if (element !== null) {
        element.scrollTop = top;
        element.scrollLeft = left;
        scrolled.add(element);
      }
    }

    if (focusLocator === null || active?.isConnected) {
      return;
    }

    const target = findElement(root, focusLocator);

    if (!(target instanceof HTMLElement || target instanceof SVGElement)) {
      return;
    }

    target.focus({ preventScroll: true });

    if (selection !== null && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
      try {
        target.setSelectionRange(selection.start, selection.end, selection.direction);
      } catch {
        // The new field's type doesn't take a selection.
      }
    }
  };
};
