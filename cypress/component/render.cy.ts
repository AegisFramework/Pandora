/**
 * Covers the render pipeline: what each return type means (void, empty
 * string, nothing), how batch() coalesces @State writes into a single
 * render and defers @Watch callbacks, plus the ready() and forceRender()
 * escape hatches. Several specs use cy.wait() to let the microtask-scheduled
 * render flush before asserting.
 */
import { Component, html, Listen, nothing, Register, Registry, ShadowComponent, State, Watch } from '../../src/index';
import { uniqueTag } from '../support/component';

describe('Render and batching', () => {
  it('leaves children untouched when render() returns void', () => {
    const tag = uniqueTag('render');

    @Register(tag)
    class TestComp extends Component {
      // No render() override, so the default void return is a pure no-op.
    }

    cy.mount(tag, '<div class="child">preserved</div>');
    cy.get(`${tag} .child`).should('have.text', 'preserved');
  });

  it('clears the DOM when render() returns an empty string', () => {
    const tag = uniqueTag('render');

    @Register(tag)
    class TestComp extends Component {
      @State() show = true;

      render() {
        if (!this.show) {
          return '';
        }

        return html`<span class="content">visible</span>`;
      }
    }

    cy.mount(tag);
    cy.get(`${tag} .content`).should('exist');

    cy.get(tag).then(($el) => {
      ($el[0] as any).show = false;
    });

    cy.wait(50);

    cy.get(tag).then(($el) => {
      expect($el[0].innerHTML.trim()).to.equal('');
    });
  });

  it('clears the DOM when render() returns lit-html nothing', () => {
    const tag = uniqueTag('render');

    @Register(tag)
    class TestComp extends Component {
      @State() show = true;

      render() {
        if (!this.show) {
          return nothing;
        }

        return html`<span class="content">visible</span>`;
      }
    }

    cy.mount(tag);
    cy.get(`${tag} .content`).should('exist');

    cy.get(tag).then(($el) => {
      ($el[0] as any).show = false;
    });

    cy.wait(50);
    cy.get(`${tag} .content`).should('not.exist');
  });

  it('skips the initial render when @State only sets defaults, so light-DOM children survive', () => {
    const tag = uniqueTag('render');

    @Register(tag)
    class ContainerComp extends Component {
      @State() open = false;

      render() {
        return '<div class="shell"><slot></slot></div>';
      }
    }

    cy.mount(tag, '<span class="child">inner</span>');

    // If the default-value assignment triggered a render, the light-DOM child would be wiped.
    cy.wait(100);
    cy.get(`${tag} .child`).should('have.text', 'inner');
  });

  it('projects captured light DOM into the slot position for string renders', () => {
    const tag = uniqueTag('render');

    @Register(tag)
    class ContainerComp extends Component {
      render() {
        return '<div class="shell"><slot></slot></div><p class="after">after</p>';
      }
    }

    cy.mount(tag, '<span class="child">inner</span>');
    cy.get(`${tag} .shell > .child`).should('have.text', 'inner');
    cy.get(`${tag} > .child`).should('not.exist');
  });

  it('defers @Watch callbacks until the batch closes, preserving assignment order', () => {
    const tag = uniqueTag('render');
    const watchCalls: Array<[string, unknown]> = [];

    @Register(tag)
    class TestComp extends Component {
      @State() x = 0;
      @State() y = 0;
      @State() z = 0;

      @Watch('x') onX(n: number) { watchCalls.push(['x', n]); }
      @Watch('y') onY(n: number) { watchCalls.push(['y', n]); }
      @Watch('z') onZ(n: number) { watchCalls.push(['z', n]); }

      render() {
        return html`<span>${this.x}-${this.y}-${this.z}</span>`;
      }
    }

    cy.mount(tag);

    cy.get(tag).then(($el) => {
      watchCalls.length = 0;
      const comp = $el[0] as any;

      comp.batch(() => {
        comp.x = 1;
        comp.y = 2;
        comp.z = 3;
      });
    });

    cy.wait(10).then(() => {
      expect(watchCalls).to.deep.equal([['x', 1], ['y', 2], ['z', 3]]);
    });
  });

  it('collapses A -> B -> A assignments so neither @Watch nor didChange fire', () => {
    const tag = uniqueTag('render');
    const watchCalls: unknown[] = [];
    const didChangeCalls: Array<[string, unknown, unknown]> = [];

    @Register(tag)
    class TestComp extends Component {
      @State() x = 0;

      @Watch('x') onX(n: unknown) { watchCalls.push(n); }

      didChange(prop: string, oldV: unknown, newV: unknown) {
        didChangeCalls.push([prop, oldV, newV]);
      }

      render() {
        return html`<span>${this.x}</span>`;
      }
    }

    cy.mount(tag);

    cy.get(tag).then(($el) => {
      watchCalls.length = 0;
      didChangeCalls.length = 0;
      const comp = $el[0] as any;

      comp.batch(() => {
        comp.x = 1;
        comp.x = 0;
      });
    });

    cy.wait(10).then(() => {
      expect(watchCalls, 'watcher should not fire for net no-op').to.deep.equal([]);
      expect(didChangeCalls, 'didChange should not fire for net no-op').to.deep.equal([]);
    });
  });

  it('coalesces all writes inside a batch into a single render pass', () => {
    const tag = uniqueTag('render');
    let renderCount = 0;

    @Register(tag)
    class TestComp extends Component {
      @State() a = 0;
      @State() b = 0;

      render() {
        renderCount++;
        return html`<span>${this.a}-${this.b}</span>`;
      }
    }

    cy.mount(tag);

    cy.get(tag).then(($el) => {
      renderCount = 0;
      const comp = $el[0] as any;

      comp.batch(() => {
        comp.a = 10;
        comp.b = 20;
      });
    });

    cy.wait(50).then(() => {
      expect(renderCount).to.equal(1);
    });
  });

  it('invokes ready() callbacks after the component mounts', () => {
    const tag = uniqueTag('render');
    let readyFired = false;

    @Register(tag)
    class TestComp extends Component {
      render() { return html`<span>ready</span>`; }
    }

    cy.then(() => {
      const root = document.querySelector('[data-cy-root]')!;
      const el = document.createElement(tag) as any;

      // Register the callback before insertion to prove it fires once the element connects.
      el.ready(() => {
        readyFired = true;
      });

      root.appendChild(el);
    });

    cy.wait(100).then(() => {
      expect(readyFired).to.be.true;
    });
  });

  it('runs ready() synchronously when the component is already mounted', () => {
    const tag = uniqueTag('render');
    let readyFired = false;

    @Register(tag)
    class TestComp extends Component {
      render() { return html`<span>ready</span>`; }
    }

    cy.mount(tag).then((el) => {
      (el as any).ready(() => {
        readyFired = true;
      });
    });

    cy.wait(10).then(() => {
      expect(readyFired).to.be.true;
    });
  });

  it('flushes pending updates synchronously when forceRender() is called', () => {
    const tag = uniqueTag('render');

    @Register(tag)
    class TestComp extends Component {
      value = 'initial';

      render() {
        return html`<span class="value">${this.value}</span>`;
      }
    }

    cy.mount(tag);
    cy.get(`${tag} .value`).should('have.text', 'initial');

    cy.get(tag).then(($el) => {
      const comp = $el[0] as any;

      // `value` is a plain field, so we need forceRender() to push the change through.
      comp.value = 'updated';
      comp.forceRender();
    });

    cy.wait(50);
    cy.get(`${tag} .value`).should('have.text', 'updated');
  });

  describe('applyRender()', () => {
    it('lets a component show a string render in the elements already on the page', () => {
      const tag = uniqueTag('apply-render');

      @Register(tag)
      class Counter extends Component {
        @State() count = 0;

        render() {
          return `<output class="count">${this.count}</output>`;
        }

        protected override applyRender(): boolean {
          const output = this.query('.count');

          if (output === null) {
            return false;
          }

          output.textContent = String(this.count);
          return true;
        }
      }

      let first: Element | undefined;

      cy.mount(tag);

      cy.get(`${tag} .count`).should('have.text', '0').then(($output) => {
        first = $output[0];
        (document.querySelector(tag) as Counter).count = 5;
      });

      cy.get(`${tag} .count`).should('have.text', '5').then(($output) => {
        expect($output[0]).to.equal(first);
      });
    });

    it('gets the markup after the render middleware, then @Listen bindings are attached and didRender() runs', () => {
      const tag = uniqueTag('apply-render');
      const calls: string[] = [];

      @Register(tag)
      class Panel extends Component {
        @State() label = 'One';

        render() {
          return `  <button class="panel__button">${this.label}</button>  `;
        }

        // Puts in a new button each time, so only a binding attached after
        // this runs finds it.
        protected override applyRender(markup: string): boolean {
          calls.push(`applyRender ${markup}`);

          const template = document.createElement('template');
          template.innerHTML = markup;
          this.replaceChildren(template.content);

          return true;
        }

        @Listen('click', { target: '.panel__button' })
        onButton() {
          calls.push('click');
        }

        didRender() {
          calls.push('didRender');
        }
      }

      let stopShaping: (() => void) | undefined;

      cy.then(() => {
        stopShaping = Registry.use('render', (component, value) => {
          return component instanceof Panel && typeof value === 'string' ? value.replace('<button', '<button data-shaped') : value;
        });
      });

      cy.mount(tag);

      cy.then(() => {
        document.querySelector<HTMLElement>(`${tag} .panel__button`)!.click();
        (document.querySelector(tag) as Panel).label = 'Two';
      });

      cy.get(`${tag} .panel__button`).should('have.text', 'Two').then(($button) => {
        $button[0].click();

        expect(calls).to.deep.equal([
          'applyRender <button data-shaped class="panel__button">One</button>',
          'didRender',
          'click',
          'applyRender <button data-shaped class="panel__button">Two</button>',
          'didRender',
          'click',
        ]);
      });

      cy.then(() => {
        stopShaping?.();
      });
    });

    it('leaves the markup to Pandora when it returns nothing, and never gets an html`` template', () => {
      const tag = uniqueTag('apply-render');
      const markups: string[] = [];

      @Register(tag)
      class Mixed extends Component {
        @State() lit = false;

        render() {
          return this.lit ? html`<p class="lit">lit</p>` : '<p class="string">string</p>';
        }

        protected override applyRender(markup: string): void {
          markups.push(markup);
        }
      }

      cy.mount(tag);

      cy.get(`${tag} .string`).should('have.text', 'string').then(() => {
        expect(markups).to.deep.equal(['<p class="string">string</p>']);
        (document.querySelector(tag) as Mixed).lit = true;
      });

      cy.get(`${tag} .lit`).should('have.text', 'lit').then(() => {
        expect(markups).to.have.length(1);
      });
    });

    it('works in a ShadowComponent, whose content is its shadow root', () => {
      const tag = uniqueTag('apply-render-shadow');

      class ShadowCounter extends ShadowComponent {
        @State() count = 0;

        render() {
          return `<output class="count">${this.count}</output>`;
        }

        protected override applyRender(): boolean {
          const output = this.query('.count');

          if (output === null) {
            return false;
          }

          output.textContent = String(this.count);
          return true;
        }
      }

      Registry.register(tag, ShadowCounter as any);
      cy.mount(tag);

      let first: Element | null = null;

      cy.then(() => {
        const counter = document.querySelector(tag) as ShadowCounter;

        first = counter.shadowRoot.querySelector('.count');
        expect(first?.textContent).to.equal('0');
        counter.count = 3;
      });

      cy.wrap(null).should(() => {
        const output = (document.querySelector(tag) as ShadowCounter).shadowRoot.querySelector('.count');

        expect(output?.textContent).to.equal('3');
        expect(output).to.equal(first);
      });
    });
  });

  describe('resetRender()', () => {
    it('makes the next html`` render draw everything anew', () => {
      const tag = uniqueTag('reset-render');

      @Register(tag)
      class Stage extends Component {
        @State() scene = 'Park';

        render() {
          return html`<div class="stage"><h2>${this.scene}</h2></div>`;
        }

        startOver() {
          this.resetRender();
        }
      }

      let stage: Element | null = null;

      cy.mount(tag);

      // An html`` render updates in place, and keeps what other code added.
      cy.then(() => {
        const element = document.querySelector(tag) as Stage;

        stage = element.querySelector('.stage');
        stage!.insertAdjacentHTML('beforeend', '<p class="added">by hand</p>');
        element.scene = 'Beach';
      });

      cy.get(`${tag} h2`).should('have.text', 'Beach').then(() => {
        const element = document.querySelector(tag) as Stage;

        expect(element.querySelector('.stage')).to.equal(stage);
        expect(element.querySelector('.added')).to.not.equal(null);

        element.startOver();

        expect(element.innerHTML).to.equal('');

        element.scene = 'Forest';
      });

      cy.get(`${tag} h2`).should('have.text', 'Forest').then(() => {
        const element = document.querySelector(tag) as Stage;

        expect(element.querySelector('.stage')).to.not.equal(stage);
        expect(element.querySelector('.added')).to.equal(null);
      });
    });

    it('starts a reconnection over when called in willMount()', () => {
      const tag = uniqueTag('reset-render');

      @Register(tag)
      class Stage extends Component {
        @State() scene = 'Park';

        startOverWhenBack = false;

        render() {
          return html`<div class="stage"><h2>${this.scene}</h2></div>`;
        }

        async willMount() {
          if (!this.isFirstMount && this.startOverWhenBack) {
            this.resetRender();
          }
        }

        protected override keepChildrenOnReconnect(): boolean {
          return this.query('.stage') !== null;
        }
      }

      const move = (element: Element): void => {
        const parent = element.parentElement!;

        element.remove();
        parent.appendChild(element);
      };

      let stage: Element | null = null;

      cy.mount(tag);

      cy.then(() => {
        const element = document.querySelector(tag) as Stage;

        stage = element.querySelector('.stage');
        stage!.insertAdjacentHTML('beforeend', '<p class="added">by hand</p>');
        move(element);
      });

      cy.get(tag).should(($element) => {
        expect(($element[0] as Stage).isReady).to.equal(true);
        expect($element[0].querySelector('.added')).to.not.equal(null);
      });

      cy.then(() => {
        const element = document.querySelector(tag) as Stage;

        element.startOverWhenBack = true;
        move(element);
      });

      cy.get(tag).should(($element) => {
        expect(($element[0] as Stage).isReady).to.equal(true);
        expect($element[0].querySelector('.added')).to.equal(null);
        expect($element[0].querySelector('.stage')).to.not.equal(stage);
        expect($element[0].querySelector('h2')?.textContent).to.equal('Park');
      });

      cy.then(() => {
        (document.querySelector(tag) as Stage).scene = 'Beach';
      });

      cy.get(`${tag} h2`).should('have.text', 'Beach');
    });

    it('starts a ShadowComponent over in its shadow root', () => {
      const tag = uniqueTag('reset-render-shadow');

      class ShadowStage extends ShadowComponent {
        @State() scene = 'Park';

        render() {
          return html`<div class="stage"><h2>${this.scene}</h2></div>`;
        }

        startOver() {
          this.resetRender();
        }
      }

      Registry.register(tag, ShadowStage as any);
      cy.mount(tag);

      cy.then(() => {
        const element = document.querySelector(tag) as ShadowStage;

        element.shadowRoot.querySelector('.stage')!.insertAdjacentHTML('beforeend', '<p class="added">by hand</p>');
        element.startOver();

        expect(element.shadowRoot.childNodes).to.have.length(0);

        element.scene = 'Beach';
      });

      cy.wrap(null).should(() => {
        const shadow = (document.querySelector(tag) as ShadowStage).shadowRoot;

        expect(shadow.querySelector('h2')?.textContent).to.equal('Beach');
        expect(shadow.querySelector('.added')).to.equal(null);
      });
    });

    describe('and @Listen bindings', () => {
      const root = (): HTMLElement => document.querySelector<HTMLElement>('[data-cy-root]')!;

      /** The component under test, and how to reach it. */
      interface ListeningStage extends HTMLElement {
        label: string;
        isReady: boolean;
        startOver(): void;
      }

      /**
       * A stage whose button is listened to through a `target` selector, with
       * a listener on the host and one on the document.
       */
      const defineListeningStage = (calls: string[]): string => {
        const tag = uniqueTag('reset-render-listen');

        @Register(tag)
        class Stage extends Component {
          @State() label = 'Old';

          render() {
            return html`<button class="button">${this.label}</button>`;
          }

          @Listen('click', { target: '.button' })
          onButton(event: Event) {
            calls.push(`button ${(event.currentTarget as HTMLElement).textContent}`);
          }

          @Listen('stage:ping')
          onHost() {
            calls.push('host');
          }

          @Listen('keydown', { target: 'document' })
          onDocument() {
            calls.push('document');
          }

          startOver() {
            this.resetRender();
          }
        }

        return tag;
      };

      const stage = (tag: string): ListeningStage => document.querySelector(tag) as unknown as ListeningStage;

      const pingHostAndDocument = (element: HTMLElement): void => {
        element.dispatchEvent(new Event('stage:ping'));
        document.dispatchEvent(new KeyboardEvent('keydown'));
      };

      it('takes a selector-targeted listener off the element it removed', () => {
        const calls: string[] = [];
        const tag = defineListeningStage(calls);

        cy.mount(tag);

        cy.then(() => {
          const old = stage(tag).querySelector<HTMLButtonElement>('.button')!;

          old.click();
          stage(tag).startOver();
          old.click();

          expect(calls).to.deep.equal(['button Old']);
        });
      });

      it('attaches it to the new element once, with the next render', () => {
        const calls: string[] = [];
        const tag = defineListeningStage(calls);
        let old: HTMLButtonElement | null = null;

        cy.mount(tag);

        cy.then(() => {
          old = stage(tag).querySelector<HTMLButtonElement>('.button');
          stage(tag).startOver();
          old!.click();

          expect(calls).to.deep.equal([]);

          stage(tag).label = 'New';
        });

        cy.get(`${tag} .button`).should('have.text', 'New').then(($button) => {
          $button[0].click();
          old!.click();

          expect(calls).to.deep.equal(['button New']);
        });
      });

      it('keeps the host and document listeners, once each', () => {
        const calls: string[] = [];
        const tag = defineListeningStage(calls);

        cy.mount(tag);

        cy.then(() => {
          const old = stage(tag).querySelector<HTMLButtonElement>('.button')!;

          stage(tag).startOver();
          pingHostAndDocument(stage(tag));
          old.click();

          expect(calls).to.deep.equal(['host', 'document']);

          stage(tag).label = 'New';
        });

        cy.get(`${tag} .button`).should('have.text', 'New').then(() => {
          pingHostAndDocument(stage(tag));

          expect(calls).to.deep.equal(['host', 'document', 'host', 'document']);
        });
      });

      it('with no render after it, a disconnect and a reconnection attach everything once, to the new elements', () => {
        const calls: string[] = [];
        const tag = defineListeningStage(calls);
        const element = document.createElement(tag) as unknown as ListeningStage;
        let old: HTMLButtonElement | null = null;

        cy.then(() => {
          root().appendChild(element);
        });

        cy.wrap(null).should(() => {
          expect(element.isReady).to.equal(true);
        });

        cy.then(() => {
          old = element.querySelector<HTMLButtonElement>('.button');
          element.startOver();
          old!.click();
          element.remove();
          old!.click();
          pingHostAndDocument(element);

          expect(calls).to.deep.equal([]);

          root().appendChild(element);
        });

        cy.wrap(null).should(() => {
          expect(element.isReady).to.equal(true);
        });

        cy.then(() => {
          const button = element.querySelector<HTMLButtonElement>('.button')!;

          expect(button).to.not.equal(old);

          button.click();
          old!.click();
          pingHostAndDocument(element);

          expect(calls).to.deep.equal(['button Old', 'host', 'document']);
        });
      });
    });
  });
});
