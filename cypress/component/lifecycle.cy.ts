/**
 * Pins down the connection lifecycle hooks: willMount/didMount/willUnmount/
 * didUnmount, the "re-connect" path via didReconnect, and didChange's firing
 * on @State mutations. The remove-then-append dance simulates a real DOM move
 * so the framework can tell first-connect from later ones.
 */
import { Component, html, Listen, Register, Registry, State } from '../../src/index';
import { uniqueTag } from '../support/component';

/** A promise and the function that resolves it, for a test to hold a lifecycle step open. */
interface Gate {
  promise: Promise<void>;
  open: () => void;
}

const gate = (): Gate => {
  let open: () => void = () => {};

  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });

  return { promise, open };
};

const root = (): HTMLElement => document.querySelector<HTMLElement>('[data-cy-root]')!;

/** Removes `element` and puts it back where it was: a move, as the browser sees it. */
const move = (element: Element): void => {
  const parent = element.parentElement!;

  element.remove();
  parent.appendChild(element);
};

/** The `firstMount` of every `pandora:ready` the element sends. */
const recordReadyEvents = (element: Element): boolean[] => {
  const firstMounts: boolean[] = [];

  element.addEventListener('pandora:ready', (event) => {
    firstMounts.push((event as CustomEvent<{ firstMount: boolean }>).detail.firstMount);
  });

  return firstMounts;
};

describe('Component lifecycle', () => {
  it('didMount fires exactly once, on the first connect', () => {
    const tag = uniqueTag('lifecycle');

    @Register(tag)
    class TestComp extends Component {
      mountCount = 0;

      async didMount() {
        this.mountCount++;
      }

      render() {
        return html`<span>ok</span>`;
      }
    }

    cy.mount(tag);

    cy.get(tag).then(($el) => {
      expect(($el[0] as any).mountCount).to.equal(1);
    });

    // Detach and reattach; didMount must not fire again.
    cy.get(tag).then(($el) => {
      const el = $el[0];
      const parent = el.parentElement!;
      el.remove();
      parent.appendChild(el);
    });

    cy.wait(50);

    cy.get(tag).then(($el) => {
      expect(($el[0] as any).mountCount).to.equal(1);
    });
  });

  it('didReconnect fires on every connect after the first one', () => {
    const tag = uniqueTag('lifecycle');

    @Register(tag)
    class TestComp extends Component {
      reconnectCount = 0;

      async didReconnect() {
        this.reconnectCount++;
      }

      render() {
        return html`<span>ok</span>`;
      }
    }

    cy.mount(tag);

    cy.get(tag).then(($el) => {
      expect(($el[0] as any).reconnectCount).to.equal(0);
    });

    cy.get(tag).then(($el) => {
      const el = $el[0];
      const parent = el.parentElement!;
      el.remove();
      parent.appendChild(el);
    });

    cy.wait(50);

    cy.get(tag).then(($el) => {
      expect(($el[0] as any).reconnectCount).to.equal(1);
    });
  });

  it('didChange receives property, old value, and new value on @State writes', () => {
    const tag = uniqueTag('lifecycle');
    const changes: Array<[string, unknown, unknown]> = [];

    @Register(tag)
    class TestComp extends Component {
      @State() count = 0;

      didChange(property: string, oldValue: unknown, newValue: unknown) {
        changes.push([property, oldValue, newValue]);
      }

      render() {
        return html`<span class="count">${this.count}</span>`;
      }
    }

    cy.mount(tag);

    cy.get(tag).then(($el) => {
      ($el[0] as any).count = 42;
    });

    cy.wait(10).then(() => {
      expect(changes).to.deep.include.members([['count', 0, 42]]);
    });
  });

  it('willMount fires on every connect, including reconnects', () => {
    const tag = uniqueTag('lifecycle');

    @Register(tag)
    class TestComp extends Component {
      willMountCount = 0;

      async willMount() {
        this.willMountCount++;
      }

      render() {
        return html`<span>ok</span>`;
      }
    }

    cy.mount(tag);

    cy.get(tag).then(($el) => {
      expect(($el[0] as any).willMountCount).to.equal(1);
    });

    cy.get(tag).then(($el) => {
      const el = $el[0];
      const parent = el.parentElement!;
      el.remove();
      parent.appendChild(el);
    });

    cy.wait(50);

    cy.get(tag).then(($el) => {
      expect(($el[0] as any).willMountCount).to.equal(2);
    });
  });

  it('willUnmount runs before the element disconnects', () => {
    const tag = uniqueTag('lifecycle');
    let willUnmountFired = false;

    @Register(tag)
    class TestComp extends Component {
      async willUnmount() {
        willUnmountFired = true;
      }

      render() {
        return html`<span>ok</span>`;
      }
    }

    cy.mount(tag);

    cy.get(tag).then(($el) => {
      $el[0].remove();
    });

    cy.wait(50).then(() => {
      expect(willUnmountFired).to.be.true;
    });
  });

  it('keeps rendering state changes after a synchronous DOM move', () => {
    const tag = uniqueTag('lifecycle');

    @Register(tag)
    class TestComp extends Component {
      @State() count = 0;

      render() {
        return html`<span class="count">${this.count}</span>`;
      }
    }

    cy.mount(tag);

    // Re-appending a connected node is a move: the browser runs
    // disconnectedCallback and connectedCallback back to back in the same
    // task — exactly what lit-html's `repeat` does when it reorders a list.
    cy.get(tag).then(($el) => {
      const el = $el[0];
      el.parentElement!.appendChild(el);
    });

    // Let both async lifecycle hooks settle completely before writing state.
    cy.wait(50);

    cy.get(tag).should(($el) => {
      expect(($el[0] as any).isReady).to.be.true;
      expect(($el[0] as any).isConnected).to.be.true;
    });

    cy.get(tag).then(($el) => {
      ($el[0] as any).count = 5;
    });

    cy.get(`${tag} .count`).should('have.text', '5');
  });

  it('reports isConnected and isReady as false as soon as the element is removed', () => {
    const tag = uniqueTag('lifecycle');

    @Register(tag)
    class TestComp extends Component {
      render() {
        return html`<span>ok</span>`;
      }
    }

    cy.mount(tag);

    cy.get(tag).then(($el) => {
      const el = $el[0] as Component;
      el.remove();

      // Matches the native `Node.isConnected` the getter shadows.
      expect(el.isConnected).to.be.false;
      expect(el.isReady).to.be.false;
    });
  });

  it('didUnmount runs after the element disconnects', () => {
    const tag = uniqueTag('lifecycle');
    let didUnmountFired = false;

    @Register(tag)
    class TestComp extends Component {
      async didUnmount() {
        didUnmountFired = true;
      }

      render() {
        return html`<span>ok</span>`;
      }
    }

    cy.mount(tag);

    cy.get(tag).then(($el) => {
      $el[0].remove();
    });

    cy.wait(50).then(() => {
      expect(didUnmountFired).to.be.true;
    });
  });

  describe('keepChildrenOnReconnect()', () => {
    it('brings a moved component back with its children, without rendering it', () => {
      const tag = uniqueTag('keep-children');
      const calls: string[] = [];

      @Register(tag)
      class ChatLog extends Component {
        render() {
          calls.push('render');
          return '<ol class="messages"></ol>';
        }

        didRender() {
          calls.push('didRender');
        }

        didReconnect() {
          calls.push('didReconnect');
        }

        @Listen('click', { target: '.messages' })
        onMessages() {
          calls.push('click');
        }

        protected override keepChildrenOnReconnect(): boolean {
          return true;
        }
      }

      let list: Element | null = null;

      cy.mount(tag);

      cy.then(() => {
        const log = document.querySelector(tag) as ChatLog;

        list = log.querySelector('.messages');
        list!.insertAdjacentHTML('beforeend', '<li>Hello</li>');
        calls.length = 0;
        move(log);
      });

      cy.get(tag).should(($log) => {
        expect(($log[0] as ChatLog).isReady).to.equal(true);
      });

      cy.then(() => {
        const log = document.querySelector(tag) as ChatLog;

        expect(log.querySelector('.messages')).to.equal(list);
        expect(log.querySelector('.messages li')?.textContent).to.equal('Hello');

        log.querySelector<HTMLElement>('.messages')!.click();

        expect(calls).to.deep.equal(['didRender', 'didReconnect', 'click']);
      });
    });

    it('is asked on each reconnection, and a component that says no is rendered again', () => {
      const tag = uniqueTag('keep-children');
      let keep = true;

      @Register(tag)
      class ChatLog extends Component {
        render() {
          return '<ol class="messages"></ol>';
        }

        protected override keepChildrenOnReconnect(): boolean {
          return keep;
        }
      }

      cy.mount(tag);

      cy.then(() => {
        const log = document.querySelector(tag) as ChatLog;

        log.querySelector('.messages')!.insertAdjacentHTML('beforeend', '<li>Hello</li>');
        move(log);
      });

      cy.get(tag).should(($log) => {
        expect(($log[0] as ChatLog).isReady).to.equal(true);
      });

      cy.then(() => {
        expect(document.querySelectorAll(`${tag} li`)).to.have.length(1);

        keep = false;
        move(document.querySelector(tag)!);
      });

      cy.get(tag).should(($log) => {
        expect(($log[0] as ChatLog).isReady).to.equal(true);
        expect($log[0].querySelectorAll('li')).to.have.length(0);
      });
    });

    it('leaves every other render alone, a forceRender() in didReconnect() and a state change included', () => {
      const tag = uniqueTag('keep-children');

      @Register(tag)
      class ChatLog extends Component {
        @State() title = 'Chat';

        redrawWhenBack = false;

        render() {
          return `<h2>${this.title}</h2><ol class="messages"></ol>`;
        }

        async didReconnect() {
          if (this.redrawWhenBack) {
            await this.forceRender();
          }
        }

        protected override keepChildrenOnReconnect(): boolean {
          return true;
        }
      }

      cy.mount(tag);

      cy.then(() => {
        const log = document.querySelector(tag) as ChatLog;

        log.querySelector('.messages')!.insertAdjacentHTML('beforeend', '<li>Hello</li>');
        log.redrawWhenBack = true;
        move(log);
      });

      cy.get(tag).should(($log) => {
        expect(($log[0] as ChatLog).isReady).to.equal(true);
        expect($log[0].querySelectorAll('li')).to.have.length(0);
      });

      cy.then(() => {
        const log = document.querySelector(tag) as ChatLog;

        log.querySelector('.messages')!.insertAdjacentHTML('beforeend', '<li>Hello</li>');
        log.title = 'Messages';
      });

      cy.get(`${tag} h2`).should('have.text', 'Messages').then(() => {
        expect(document.querySelectorAll(`${tag} li`)).to.have.length(0);
      });
    });
  });

  describe('an element that leaves the page before its mount finished', () => {
    it('doesn\'t run didMount() or become ready when its first render lands after it left', () => {
      const tag = uniqueTag('left-early');
      const calls: string[] = [];
      const renderGate = gate();

      @Register(tag)
      class Slow extends Component {
        async render() {
          calls.push('render');
          await renderGate.promise;

          return '<p>late</p>';
        }

        didMount() {
          calls.push('didMount');
        }
      }

      const element = document.createElement(tag) as Slow;
      const readyEvents = recordReadyEvents(element);
      const mounted: Element[] = [];
      let stopObserving: (() => void) | undefined;

      element.ready(() => calls.push('ready()'));

      cy.then(() => {
        stopObserving = Registry.onMount((component) => {
          if (component === element) {
            mounted.push(component);
          }
        });

        root().appendChild(element);
      });

      cy.wrap(null).should(() => {
        expect(calls).to.deep.equal(['render']);
      });

      cy.then(() => {
        element.remove();
        renderGate.open();
      });

      cy.wait(20);

      cy.then(() => {
        stopObserving?.();

        expect(element.innerHTML).to.equal('<p>late</p>');
        expect(calls).to.deep.equal(['render']);
        expect(element.isReady).to.equal(false);
        expect(readyEvents).to.deep.equal([]);
        expect(mounted).to.deep.equal([]);
      });
    });

    it('mounts on its next connection, with didMount(), and keeps the page\'s markup as its slot content', () => {
      const tag = uniqueTag('left-early');
      const calls: string[] = [];
      const renderGate = gate();

      @Register(tag)
      class Slow extends Component {
        async render() {
          calls.push('render');
          await renderGate.promise;

          return '<p>late</p><slot></slot>';
        }

        didMount() {
          calls.push('didMount');
        }

        didReconnect() {
          calls.push('didReconnect');
        }
      }

      const element = document.createElement(tag) as Slow;
      const readyEvents = recordReadyEvents(element);

      element.innerHTML = '<b>page</b>';
      element.ready(() => calls.push('ready()'));

      cy.then(() => {
        root().appendChild(element);
      });

      cy.wrap(null).should(() => {
        expect(calls).to.deep.equal(['render']);
      });

      cy.then(() => {
        element.remove();
        renderGate.open();
      });

      cy.wait(20);

      cy.then(() => {
        expect(element.innerHTML).to.equal('<p>late</p><b>page</b>');

        root().appendChild(element);
      });

      cy.wrap(null).should(() => {
        expect(element.isReady).to.equal(true);
      });

      cy.then(() => {
        expect(calls).to.deep.equal(['render', 'render', 'didMount', 'ready()']);
        expect(readyEvents).to.deep.equal([true]);
        expect(element.isFirstMount).to.equal(false);
        expect(element.slotContent).to.equal('<b>page</b>');
        expect(element.innerHTML).to.equal('<p>late</p><b>page</b>');
      });
    });

    it('mounts once, on the connection it ends up in, when it moves while willMount() runs', () => {
      const tag = uniqueTag('left-early');
      const calls: string[] = [];
      const willMountGate = gate();

      @Register(tag)
      class SlowStart extends Component {
        async willMount() {
          calls.push('willMount');
          await willMountGate.promise;
        }

        render() {
          calls.push('render');
          return '<p>ok</p>';
        }

        didMount() {
          calls.push('didMount');
        }

        didReconnect() {
          calls.push('didReconnect');
        }
      }

      const element = document.createElement(tag) as SlowStart;
      const readyEvents = recordReadyEvents(element);

      cy.then(() => {
        root().appendChild(element);
        move(element);
        willMountGate.open();
      });

      cy.wrap(null).should(() => {
        expect(element.isReady).to.equal(true);
      });

      cy.wait(20);

      cy.then(() => {
        expect(calls).to.deep.equal(['willMount', 'willMount', 'render', 'didMount']);
        expect(readyEvents).to.deep.equal([true]);
      });
    });

    it('isn\'t ready off the page when it left during didMount(), and comes back with didReconnect()', () => {
      const tag = uniqueTag('left-early');
      const calls: string[] = [];
      const didMountGate = gate();

      @Register(tag)
      class SlowSetup extends Component {
        render() {
          return '<p>ok</p>';
        }

        async didMount() {
          calls.push('didMount');
          await didMountGate.promise;
        }

        didReconnect() {
          calls.push('didReconnect');
        }
      }

      const element = document.createElement(tag) as SlowSetup;
      const readyEvents = recordReadyEvents(element);

      cy.then(() => {
        root().appendChild(element);
      });

      cy.wrap(null).should(() => {
        expect(calls).to.deep.equal(['didMount']);
      });

      cy.then(() => {
        element.remove();
        didMountGate.open();
      });

      cy.wait(20);

      cy.then(() => {
        expect(element.isReady).to.equal(false);
        expect(element.isFirstMount).to.equal(false);
        expect(readyEvents).to.deep.equal([]);

        root().appendChild(element);
      });

      cy.wrap(null).should(() => {
        expect(element.isReady).to.equal(true);
      });

      cy.then(() => {
        expect(calls).to.deep.equal(['didMount', 'didReconnect']);
        expect(readyEvents).to.deep.equal([false]);
      });
    });

    it('runs didMount() once when it moves while didMount() runs: the new connection runs didReconnect()', () => {
      const tag = uniqueTag('left-early');
      const calls: string[] = [];
      const didMountGate = gate();

      @Register(tag)
      class SlowSetup extends Component {
        render() {
          return '<p>ok</p>';
        }

        async didMount() {
          calls.push('didMount');
          await didMountGate.promise;
        }

        didReconnect() {
          calls.push(`didReconnect, first mount: ${this.isFirstMount}`);
        }
      }

      const element = document.createElement(tag) as SlowSetup;
      const readyEvents = recordReadyEvents(element);

      cy.then(() => {
        root().appendChild(element);
      });

      cy.wrap(null).should(() => {
        expect(calls).to.deep.equal(['didMount']);
      });

      // The new connection doesn't wait for the first one's didMount().
      cy.then(() => {
        move(element);
      });

      cy.wrap(null).should(() => {
        expect(element.isReady).to.equal(true);
      });

      cy.then(() => {
        didMountGate.open();
      });

      cy.wait(20);

      cy.then(() => {
        expect(calls).to.deep.equal(['didMount', 'didReconnect, first mount: false']);
        expect(readyEvents).to.deep.equal([false]);
        expect(element.isReady).to.equal(true);
        expect(element.isFirstMount).to.equal(false);
      });
    });
  });
});
