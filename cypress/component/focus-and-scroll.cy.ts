/**
 * A string render replaces every element inside the component. With
 * `keepFocusAndScroll` on, Pandora gives the replacement of the focused
 * element its focus (and text selection) back, and scrolls the replacement
 * of each scrolled element to the same place, finding them by `data-key`,
 * `id` or position. It's off by default.
 */
import { Component, html, Registry, ShadowComponent, State } from '../../src/index';
import { uniqueTag } from '../support/component';

const LIST = '<div class="list" style="height: 50px; overflow: auto"><div style="height: 500px">rows</div></div>';

const root = (): Element => document.querySelector('[data-cy-root]')!;

describe('string renders with keepFocusAndScroll', () => {
  it('give focus back to the element in the same place, and keep scroll positions', () => {
    const tag = uniqueTag('keep-position');

    class Panel extends Component {
      static override keepFocusAndScroll = true;

      @State() count = 0;

      render() {
        return `${LIST}<button class="more">${this.count}</button>`;
      }
    }

    Registry.register(tag, Panel as any);
    cy.mount(tag);

    cy.then(() => {
      const element = document.querySelector(tag) as Panel;
      element.querySelector<HTMLElement>('.more')!.focus();
      element.querySelector('.list')!.scrollTop = 100;
    });

    // The scroll event that records the list arrives asynchronously.
    cy.wait(50);

    cy.then(() => {
      (document.querySelector(tag) as Panel).count = 1;
    });

    cy.get(`${tag} .more`).should('have.text', '1').then(($button) => {
      expect(document.activeElement).to.equal($button[0]);
      expect(document.querySelector(`${tag} .list`)!.scrollTop).to.equal(100);
    });
  });

  it('find an element by data-key when the order changes', () => {
    const tag = uniqueTag('keep-key');

    class Choices extends Component {
      static override keepFocusAndScroll = true;

      @State() order = ['a', 'b', 'c'];

      render() {
        return this.order.map((key) => `<button data-key="${key}">${key}</button>`).join('');
      }
    }

    Registry.register(tag, Choices as any);
    cy.mount(tag);

    cy.then(() => {
      const element = document.querySelector(tag) as Choices;
      element.querySelector<HTMLElement>('[data-key="b"]')!.focus();
      element.order = ['c', 'b', 'a'];
    });

    cy.get(`${tag} button`).first().should('have.text', 'c');

    cy.then(() => {
      expect(document.activeElement?.getAttribute('data-key')).to.equal('b');
    });
  });

  it('keep the text selection of a field', () => {
    const tag = uniqueTag('keep-selection');

    class Search extends Component {
      static override keepFocusAndScroll = true;

      @State() hint = 'first';

      render() {
        return `<input class="query" value="hello world"><small>${this.hint}</small>`;
      }
    }

    Registry.register(tag, Search as any);
    cy.mount(tag);

    cy.then(() => {
      const input = document.querySelector<HTMLInputElement>(`${tag} .query`)!;
      input.focus();
      input.setSelectionRange(2, 5);
      (document.querySelector(tag) as Search).hint = 'second';
    });

    cy.get(`${tag} small`).should('have.text', 'second');

    cy.then(() => {
      const input = document.querySelector<HTMLInputElement>(`${tag} .query`)!;

      expect(document.activeElement).to.equal(input);
      expect([input.selectionStart, input.selectionEnd]).to.deep.equal([2, 5]);
    });
  });

  it('never take focus from outside the component', () => {
    const tag = uniqueTag('keep-outside');

    class Ticker extends Component {
      static override keepFocusAndScroll = true;

      @State() count = 0;

      render() {
        return `<button>${this.count}</button>`;
      }
    }

    Registry.register(tag, Ticker as any);
    cy.mount(tag);

    cy.then(() => {
      const outside = document.createElement('input');
      root().appendChild(outside);
      outside.focus();
      (document.querySelector(tag) as Ticker).count = 1;
    });

    cy.get(`${tag} button`).should('have.text', '1');

    cy.then(() => {
      expect(document.activeElement?.tagName).to.equal('INPUT');
    });
  });

  it('work inside a ShadowComponent', () => {
    const tag = uniqueTag('keep-shadow');

    class Panel extends ShadowComponent {
      static override keepFocusAndScroll = true;

      @State() count = 0;

      render() {
        return `${LIST}<button class="more">${this.count}</button>`;
      }
    }

    Registry.register(tag, Panel as any);
    cy.mount(tag);

    cy.then(() => {
      const shadow = (document.querySelector(tag) as Panel).shadowRoot;
      shadow.querySelector<HTMLElement>('.more')!.focus();
      shadow.querySelector('.list')!.scrollTop = 100;
    });

    cy.wait(50);

    cy.then(() => {
      (document.querySelector(tag) as Panel).count = 1;
    });

    cy.wait(50);

    cy.then(() => {
      const shadow = (document.querySelector(tag) as Panel).shadowRoot;

      expect(shadow.querySelector('.more')!.textContent).to.equal('1');
      expect(shadow.activeElement).to.equal(shadow.querySelector('.more'));
      expect(shadow.querySelector('.list')!.scrollTop).to.equal(100);
    });
  });

  it('is off unless the class turns it on', () => {
    const tag = uniqueTag('keep-off');

    class Manual extends Component {
      @State() count = 0;

      render() {
        return `<button>${this.count}</button>`;
      }
    }

    Registry.register(tag, Manual as any);
    cy.mount(tag);

    cy.then(() => {
      document.querySelector<HTMLElement>(`${tag} button`)!.focus();
      (document.querySelector(tag) as Manual).count = 1;
    });

    cy.get(`${tag} button`).should('have.text', '1');

    cy.then(() => {
      expect(document.activeElement).to.equal(document.body);
    });
  });

  it('leave lit-html renders alone, which keep their elements', () => {
    const tag = uniqueTag('keep-lit');

    class Lit extends Component {
      @State() count = 0;

      render() {
        return html`<button>${this.count}</button>`;
      }
    }

    Registry.register(tag, Lit as any);
    cy.mount(tag);

    cy.then(() => {
      const button = document.querySelector<HTMLElement>(`${tag} button`)!;
      button.focus();
      (document.querySelector(tag) as Lit).count = 1;
    });

    cy.get(`${tag} button`).should('have.text', '1').then(($button) => {
      expect(document.activeElement).to.equal($button[0]);
    });
  });
});
