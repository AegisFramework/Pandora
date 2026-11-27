/**
 * Elements that exist before their class is defined, and elements created
 * from code:
 *
 *  - values assigned to an element before its class was defined are kept,
 *    through the class's setters and reactive fields;
 *  - an `@Attribute` or `@Property({ attribute })` default doesn't make
 *    `document.createElement()` throw: it's written once the element
 *    connects, before the first render.
 */
import { Attribute, Component, html, Property, Registry, State } from '../../src/index';
import { uniqueTag } from '../support/component';

const root = (): Element => document.querySelector('[data-cy-root]')!;

describe('values assigned before the class is defined', () => {
  it('are kept for plain fields, reactive fields and setters', () => {
    const tag = uniqueTag('upgrade-values');
    const element = document.createElement(tag) as any;
    element.plain = 'early-plain';
    element.state = 'early-state';
    element.property = 'early-property';
    element.attribute = 'early-attribute';
    element.setterValue = 'early-setter';
    root().appendChild(element);

    class Upgraded extends Component {
      plain = 'default-plain';
      @State() state = 'default-state';
      @Property() property = 'default-property';
      @Attribute() attribute = 'default-attribute';
      stored = 'default-setter';

      set setterValue(value: string) {
        this.stored = value;
      }

      get setterValue(): string {
        return this.stored;
      }

      render() {
        return html`<p>${this.plain}|${this.state}|${this.property}|${this.attribute}|${this.stored}</p>`;
      }
    }

    Registry.register(tag, Upgraded as any);

    cy.get(`${tag} p`).should('have.text', 'early-plain|early-state|early-property|early-attribute|early-setter');
    cy.get(tag).should('have.attr', 'attribute', 'early-attribute');
  });

  it('stay reactive after they are kept', () => {
    const tag = uniqueTag('upgrade-reactive');
    const element = document.createElement(tag) as any;
    element.count = 5;
    root().appendChild(element);

    class Counter extends Component {
      @State() count = 0;

      render() {
        return html`<p>${this.count}</p>`;
      }
    }

    Registry.register(tag, Counter as any);

    cy.get(`${tag} p`).should('have.text', '5');

    cy.then(() => {
      element.count = 6;
    });

    cy.get(`${tag} p`).should('have.text', '6');
  });

  it('warns when a value can\'t be kept', () => {
    const tag = uniqueTag('upgrade-getter');
    const warnings: string[] = [];
    const originalWarn = console.warn;
    const element = document.createElement(tag) as any;
    element.total = 3;
    root().appendChild(element);

    class ReadOnly extends Component {
      get total(): number {
        return 1;
      }

      render() {
        return html`<p>${this.total}</p>`;
      }
    }

    cy.then(() => {
      console.warn = (...parts: unknown[]) => {
        warnings.push(parts.map(String).join(' '));
      };

      Registry.register(tag, ReadOnly as any);
    });

    cy.get(`${tag} p`).should('have.text', '1');

    cy.then(() => {
      console.warn = originalWarn;
      expect(warnings.some((warning) => warning.includes(`<${tag}> was given \`total\``))).to.equal(true);
    });
  });
});

describe('attribute defaults of elements created from code', () => {
  it('don\'t make createElement() throw, and are written on connect', () => {
    const tag = uniqueTag('attribute-default');

    class Sized extends Component {
      @Attribute() size = 3;
      @Attribute() open = true;
      @Property({ attribute: 'data-label' }) label = 'first';

      render() {
        return html`<p>${this.size}</p>`;
      }
    }

    Registry.register(tag, Sized as any);

    cy.then(() => {
      const element = document.createElement(tag);
      expect(element.attributes.length).to.equal(0);

      root().appendChild(element);
      expect(element.getAttribute('size')).to.equal('3');
      expect(element.hasAttribute('open')).to.equal(true);
      expect(element.getAttribute('data-label')).to.equal('first');
    });

    cy.get(`${tag} p`).should('have.text', '3');
  });

  it('give way to an attribute or a value set before connecting', () => {
    const tag = uniqueTag('attribute-default-order');

    class Sized extends Component {
      @Attribute() size = 3;
      @Attribute() open = true;

      render() {
        return html`<p>${this.size}</p>`;
      }
    }

    Registry.register(tag, Sized as any);

    cy.then(() => {
      const element = document.createElement(tag) as Sized;
      element.setAttribute('size', '7');
      element.open = false;
      root().appendChild(element);

      expect(element.getAttribute('size')).to.equal('7');
      expect(element.hasAttribute('open')).to.equal(false);
    });

    cy.get(`${tag} p`).should('have.text', '7');
  });

  it('work with new and Registry.instantiate()', () => {
    const tag = uniqueTag('attribute-default-new');

    class Sized extends Component {
      @Attribute() size = 3;

      render() {
        return html`<p>${this.size}</p>`;
      }
    }

    Registry.register(tag, Sized as any);

    cy.then(() => {
      const constructed = new Sized();
      const instantiated = Registry.instantiate<Sized>(tag, { size: 4 });

      root().append(constructed, instantiated);
      expect(constructed.getAttribute('size')).to.equal('3');
      expect(instantiated.getAttribute('size')).to.equal('4');
    });
  });
});
