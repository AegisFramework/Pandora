/**
 * Tests for @Listen — the decorator that binds a method as a DOM event
 * listener on the Component (or a descendant selected by `target`). Covers
 * host-bound listeners, `{ once: true }`, shadow-root selector targets,
 * survival across rerenders that replace the selector target, the
 * container-component case where render() is inherited and children come
 * from pre-existing markup, and delegation: the matched element, the search
 * stopping at the listening element, and shadow roots.
 */
import { Component, html, Listen, Register, ShadowComponent, State } from '../../src/index';
import { uniqueTag } from '../support/component';

describe('@Listen decorator', () => {
  it('binds the handler to the component host for the configured event', () => {
    const tag = uniqueTag('listen');

    @Register(tag)
    class TestComp extends Component {
      clicked = false;

      @Listen('click')
      onClick() {
        this.clicked = true;
      }

      render() {
        return html`<span class="target">click me</span>`;
      }
    }

    cy.mount(tag);
    cy.get(tag).click();

    cy.get(tag).then(($el) => {
      expect(($el[0] as any).clicked).to.be.true;
    });
  });

  it('invokes the handler at most once when { once: true } is set', () => {
    const tag = uniqueTag('listen');

    @Register(tag)
    class TestComp extends Component {
      count = 0;

      @Listen('click', { once: true })
      onClick() {
        this.count++;
      }

      render() {
        return html`<span class="target">click me</span>`;
      }
    }

    cy.mount(tag);
    cy.get(tag).click();
    cy.get(tag).click();
    cy.wait(50);

    cy.get(tag).then(($el) => {
      expect(($el[0] as any).count).to.equal(1);
    });
  });

  it('delegates events for selector targets inside a ShadowComponent root', () => {
    const tag = uniqueTag('listen');

    @Register(tag)
    class TestComp extends ShadowComponent {
      clicked = false;

      @Listen('click', { target: '.inner' })
      onInnerClick() {
        this.clicked = true;
      }

      render() {
        return html`<div class="inner">click inner</div>`;
      }
    }

    cy.mount(tag);

    // _attachListeners runs after _render so .inner exists on the first mount.
    cy.get(tag).then(($el) => {
      const inner = ($el[0] as any).shadowRoot.querySelector('.inner') as HTMLElement;
      inner.click();
    });

    cy.get(tag).then(($el) => {
      expect(($el[0] as any).clicked).to.be.true;
    });
  });

  it('keeps the selector target wired after a rerender replaces the matching node', () => {
    const tag = uniqueTag('listen');

    @Register(tag)
    class TestComp extends Component {
      @State() version = 1;
      clickCount = 0;

      @Listen('click', { target: '.target' })
      onTargetClick() {
        this.clickCount++;
      }

      render() {
        // A plain-string render fully replaces the host's inner DOM on each call.
        return `<div class="target">v${this.version}</div>`;
      }
    }

    cy.mount(tag);
    cy.get(`${tag} .target`).click();

    cy.get(tag).then(($el) => {
      expect(($el[0] as any).clickCount).to.equal(1);
    });

    // Bumping version triggers a rerender that swaps the .target node.
    cy.get(tag).then(($el) => {
      ($el[0] as any).version = 2;
    });

    cy.wait(50);
    cy.get(`${tag} .target`).should('have.text', 'v2');

    // The new node should still route clicks to the handler.
    cy.get(`${tag} .target`).click();

    cy.get(tag).then(($el) => {
      expect(($el[0] as any).clickCount).to.equal(2);
    });
  });

  it('attaches listeners for container components that inherit render()', () => {
    const tag = uniqueTag('listen');

    @Register(tag)
    class TestComp extends Component {
      clicked = 0;

      @Listen('click')
      onClick() { this.clicked++; }

      // No render() override — the component relies on pre-existing HTML children.
    }

    cy.then(() => {
      const root = document.querySelector('[data-cy-root]')!;
      const el = document.createElement(tag);
      el.innerHTML = '<button class="target">click me</button>';
      root.appendChild(el);
    });

    cy.wait(50);
    cy.get(`${tag} .target`).click();

    cy.get(tag).then(($el) => {
      expect(($el[0] as any).clicked).to.equal(1);
    });
  });

  it('keeps every listener working after the component moves', () => {
    const tag = uniqueTag('listen-move');
    const calls: string[] = [];

    @Register(tag)
    class Moving extends Component {
      @Listen('click')
      onHost() {
        calls.push('host');
      }

      @Listen('resize', { target: 'window' })
      onWindow() {
        calls.push('window');
      }

      @Listen('click', { target: '.inside' })
      onTarget() {
        calls.push('target');
      }

      @Listen('click', { delegate: 'button' })
      onButton() {
        calls.push('button');
      }

      render() {
        return html`<button class="inside">go</button>`;
      }
    }

    cy.mount(tag);

    cy.then(() => {
      const other = document.createElement('div');
      document.querySelector('[data-cy-root]')!.appendChild(other);
      other.appendChild(document.querySelector(tag)!);
    });

    cy.get(tag).should(($element) => {
      expect(($element[0] as Moving).isReady).to.equal(true);
    });

    cy.then(() => {
      document.querySelector<HTMLElement>(`${tag} .inside`)!.click();
      window.dispatchEvent(new Event('resize'));

      // The click on the button reaches the host, the target and the delegate once each.
      expect([...calls].sort()).to.deep.equal(['button', 'host', 'target', 'window']);
    });
  });

  describe('a component removed before its first render finished', () => {
    const root = (): HTMLElement => document.querySelector<HTMLElement>('[data-cy-root]')!;

    /** A component whose first render waits until the test calls `finishRender()`. */
    interface SlowComponent {
      tag: string;
      renderStarted: () => boolean;
      finishRender: () => void;
    }

    const defineSlowComponent = (calls: string[]): SlowComponent => {
      const tag = uniqueTag('listen-slow');
      let renders = 0;
      let finishRender: () => void = () => {};

      const rendered = new Promise<void>((resolve) => {
        finishRender = resolve;
      });

      @Register(tag)
      class Slow extends Component {
        @Listen('resize', { target: 'window' })
        onWindow() {
          calls.push('window');
        }

        @Listen('keydown', { target: 'document' })
        onDocument() {
          calls.push('document');
        }

        async render() {
          renders++;
          await rendered;

          return html`<span>slow</span>`;
        }
      }

      return { tag, renderStarted: () => renders > 0, finishRender };
    };

    /** Puts the element on the page, and takes it off while its first render waits. */
    const removeWhileRendering = (element: Element, slow: SlowComponent): void => {
      cy.then(() => {
        root().appendChild(element);
      });

      cy.wrap(null).should(() => {
        expect(slow.renderStarted()).to.equal(true);
      });

      cy.then(() => {
        element.remove();
        slow.finishRender();
      });

      cy.wait(20);
    };

    const dispatchWindowAndDocumentEvents = (): void => {
      window.dispatchEvent(new Event('resize'));
      document.dispatchEvent(new KeyboardEvent('keydown'));
    };

    it('leaves no window or document listener behind', () => {
      const calls: string[] = [];
      const slow = defineSlowComponent(calls);

      removeWhileRendering(document.createElement(slow.tag), slow);

      cy.then(() => {
        dispatchWindowAndDocumentEvents();

        expect(calls).to.deep.equal([]);
      });
    });

    it('listens again, once, when it comes back', () => {
      const calls: string[] = [];
      const slow = defineSlowComponent(calls);
      const element = document.createElement(slow.tag) as Component;

      removeWhileRendering(element, slow);

      // The first connection's late render didn't make the element ready, so
      // it's ready once the second connection has rendered.
      cy.then(() => {
        expect(element.isReady).to.equal(false);

        root().appendChild(element);
      });

      cy.wrap(null).should(() => {
        expect(element.isReady).to.equal(true);
      });

      cy.then(() => {
        dispatchWindowAndDocumentEvents();

        expect(calls).to.deep.equal(['window', 'document']);

        element.remove();
        dispatchWindowAndDocumentEvents();

        expect(calls).to.deep.equal(['window', 'document']);
      });
    });
  });

  describe('delegation', () => {
    const root = (): HTMLElement => document.querySelector<HTMLElement>('[data-cy-root]')!;

    it('passes the element that matched the delegate selector', () => {
      const tag = uniqueTag('listen-delegate');
      const picked: string[] = [];

      @Register(tag)
      class Picker extends Component {
        @Listen('click', { delegate: 'button' })
        onPick(_event: MouseEvent, button: HTMLButtonElement) {
          picked.push(button.dataset.id!);
        }

        render() {
          return html`<button data-id="first"><span class="label">First</span></button>`;
        }
      }

      cy.mount(tag);
      cy.get(`${tag} .label`).click();

      cy.then(() => {
        expect(picked).to.deep.equal(['first']);
      });
    });

    it('never matches an element outside the component', () => {
      const tag = uniqueTag('listen-delegate');
      let calls = 0;

      @Register(tag)
      class Inner extends Component {
        @Listen('click', { delegate: '.card' })
        onCard() {
          calls++;
        }

        render() {
          return html`<span class="label">inside</span>`;
        }
      }

      cy.then(() => {
        root().innerHTML = `<section class="card"><${tag}></${tag}></section>`;
      });

      cy.get(tag).should(($element) => {
        expect(($element[0] as Inner).isReady).to.equal(true);
      });

      cy.get(`${tag} .label`).click();

      cy.then(() => {
        expect(calls).to.equal(0);
      });
    });

    it('lets the component itself match, as closest() does', () => {
      const tag = uniqueTag('listen-delegate');
      const matched: Element[] = [];

      @Register(tag)
      class Host extends Component {
        @Listen('click', { delegate: '[data-action]' })
        onAction(_event: Event, element: Element) {
          matched.push(element);
        }

        render() {
          return html`<span class="label">inside</span>`;
        }
      }

      cy.then(() => {
        root().innerHTML = `<div data-action="outer"><${tag} data-action="self"></${tag}></div>`;
      });

      cy.get(tag).should(($element) => {
        expect(($element[0] as Host).isReady).to.equal(true);
      });

      cy.get(`${tag} .label`).click();

      cy.then(() => {
        expect(matched).to.have.length(1);
        expect((matched[0] as HTMLElement).dataset.action).to.equal('self');
      });
    });

    it('matches inside a ShadowComponent root', () => {
      const tag = uniqueTag('listen-delegate-shadow');
      const picked: string[] = [];

      @Register(tag)
      class ShadowPicker extends ShadowComponent {
        @Listen('click', { delegate: 'button' })
        onPick(_event: MouseEvent, button: HTMLButtonElement) {
          picked.push(button.dataset.id!);
        }

        render() {
          return html`<button data-id="shadowed"><span class="label">Go</span></button>`;
        }
      }

      cy.mount(tag);

      cy.get(tag).then(($element) => {
        ($element[0] as ShadowPicker).shadowRoot!.querySelector<HTMLElement>('.label')!.click();
      });

      cy.then(() => {
        expect(picked).to.deep.equal(['shadowed']);
      });
    });

    it('matches children slotted into a ShadowComponent', () => {
      const tag = uniqueTag('listen-delegate-shadow');
      const picked: string[] = [];

      @Register(tag)
      class Slotted extends ShadowComponent {
        @Listen('click', { delegate: 'button' })
        onPick(_event: MouseEvent, button: HTMLButtonElement) {
          picked.push(button.dataset.id!);
        }

        render() {
          return html`<div class="frame"><slot></slot></div>`;
        }
      }

      cy.then(() => {
        root().innerHTML = `<${tag}><button data-id="slotted">Slotted</button></${tag}>`;
      });

      cy.get(tag).should(($element) => {
        expect(($element[0] as Slotted).isReady).to.equal(true);
      });

      cy.get(`${tag} button`).click();

      cy.then(() => {
        expect(picked).to.deep.equal(['slotted']);
      });
    });

    it('catches events that stay inside a shadow root with a target there', () => {
      const tag = uniqueTag('listen-delegate-shadow');
      const changed: string[] = [];

      @Register(tag)
      class Form extends ShadowComponent {
        @Listen('change', { target: '.fields', delegate: 'select' })
        onChange(_event: Event, select: HTMLSelectElement) {
          changed.push(select.name);
        }

        render() {
          return html`<div class="fields"><select name="size"><option>S</option><option>M</option></select></div>`;
        }
      }

      cy.mount(tag);

      cy.get(tag).then(($element) => {
        const select = ($element[0] as Form).shadowRoot!.querySelector('select')!;

        // A change event isn't composed, so it never reaches the host.
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });

      cy.then(() => {
        expect(changed).to.deep.equal(['size']);
      });
    });

    it("doesn't reach into another component's shadow root", () => {
      const outerTag = uniqueTag('listen-delegate-outer');
      const innerTag = uniqueTag('listen-delegate-inner');
      let outerCalls = 0;

      @Register(innerTag)
      class Nested extends ShadowComponent {
        render() {
          return html`<button class="own">Own</button>`;
        }
      }

      @Register(outerTag)
      class Outer extends Component {
        @Listen('click', { delegate: 'button' })
        onButton() {
          outerCalls++;
        }

        render() {
          return `<${innerTag}></${innerTag}>`;
        }
      }

      cy.mount(outerTag);

      cy.get(innerTag).should(($element) => {
        expect(($element[0] as Nested).isReady).to.equal(true);
      });

      cy.get(innerTag).then(($element) => {
        ($element[0] as Nested).shadowRoot!.querySelector<HTMLElement>('.own')!.click();
      });

      cy.get(outerTag).then(($element) => {
        expect(($element[0] as Outer).isReady).to.equal(true);
        expect(outerCalls).to.equal(0);
      });
    });

    it('fires a delegated once listener on the first matching event only', () => {
      const tag = uniqueTag('listen-delegate');
      let calls = 0;

      @Register(tag)
      class Once extends Component {
        @Listen('click', { delegate: '.go', once: true })
        onGo() {
          calls++;
        }

        render() {
          return html`<span class="other">other</span><button class="go">go</button>`;
        }
      }

      cy.mount(tag);
      cy.get(`${tag} .other`).click();

      cy.then(() => {
        expect(calls).to.equal(0);
      });

      cy.get(`${tag} .go`).click();
      cy.get(`${tag} .go`).click();

      cy.get(tag).then(($element) => {
        expect(($element[0] as Once).isReady).to.equal(true);
        expect(calls).to.equal(1);
      });
    });

    it('searches the whole document for a document-level listener', () => {
      const tag = uniqueTag('listen-delegate');
      const closed: string[] = [];

      @Register(tag)
      class Closer extends Component {
        @Listen('click', { target: 'document', delegate: '[data-close]' })
        onClose(_event: Event, trigger: HTMLElement) {
          closed.push(trigger.dataset.close!);
        }

        render() {
          return html`<span>closer</span>`;
        }
      }

      cy.then(() => {
        root().innerHTML = `<${tag}></${tag}><button data-close="elsewhere"><span class="label">Close</span></button>`;
      });

      cy.get(tag).should(($element) => {
        expect(($element[0] as Closer).isReady).to.equal(true);
      });

      cy.get('[data-close] .label').click();

      cy.then(() => {
        expect(closed).to.deep.equal(['elsewhere']);
      });
    });

    it('stays inside a selector target', () => {
      const tag = uniqueTag('listen-delegate');
      const picked: string[] = [];

      @Register(tag)
      class Lists extends Component {
        @Listen('click', { target: '.list', delegate: '[data-id]' })
        onItem(_event: Event, item: HTMLElement) {
          picked.push(item.dataset.id!);
        }

        render() {
          return html`<div data-id="wrapper"><ul class="list"><li data-id="item">Item</li><li class="plain">Plain</li></ul></div>`;
        }
      }

      cy.mount(tag);
      cy.get(`${tag} .plain`).click();
      cy.get(`${tag} [data-id="item"]`).click();

      cy.then(() => {
        expect(picked).to.deep.equal(['item']);
      });
    });
  });
});
