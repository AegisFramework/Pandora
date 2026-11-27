/**
 * What a component class tells about itself and its instances:
 *
 *  - `reactiveFields(Class)` lists the `@State`, `@Property` and `@Attribute`
 *    fields, inherited ones included;
 *  - `Class.connectedInstances()` holds the instances that are in the
 *    document, by exact class;
 *  - a reactive field with a native element property's name is reported
 *    once per class, naming the class.
 */
import { Attribute, Component, html, Property, reactiveFields, Registry, ShadowComponent, State } from '../../src/index';
import { uniqueTag } from '../support/component';

const root = (): Element => document.querySelector('[data-cy-root]')!;

const captureWarnings = (run: () => void): string[] => {
  const warnings: string[] = [];
  const originalWarn = console.warn;

  console.warn = (...parts: unknown[]) => {
    warnings.push(parts.map(String).join(' '));
  };

  try {
    run();
  } finally {
    console.warn = originalWarn;
  }

  return warnings;
};

describe('reactiveFields()', () => {
  it('lists the reactive fields, inherited ones included', () => {
    class Base extends Component {
      @State() count = 0;
      plain = 1;
    }

    class Child extends Base {
      @Attribute() step = 1;
      @Property() label = '';
    }

    expect([...reactiveFields(Base)]).to.deep.equal(['count']);
    expect([...reactiveFields(Child)].sort()).to.deep.equal(['count', 'label', 'step']);
  });

  it('returns a copy, and an empty set for a class without decorators', () => {
    class Counter extends Component {
      @State() count = 0;
    }

    const fields = reactiveFields(Counter);
    fields.add('extra');

    expect([...reactiveFields(Counter)]).to.deep.equal(['count']);
    expect(reactiveFields(class extends Component {}).size).to.equal(0);
  });
});

describe('connectedInstances()', () => {
  it('holds the instances in the document, and drops removed ones', () => {
    const tag = uniqueTag('connected');

    class Item extends Component {
      render() {
        return html`<span>item</span>`;
      }
    }

    Registry.register(tag, Item as any);

    cy.then(() => {
      root().innerHTML = `<${tag}></${tag}><${tag}></${tag}>`;
    });

    cy.then(() => {
      const [first, second] = Array.from(document.querySelectorAll(tag));

      expect([...Item.connectedInstances()]).to.deep.equal([first, second]);

      first.remove();
      expect([...Item.connectedInstances()]).to.deep.equal([second]);
    });
  });

  it('keeps one entry for an instance that moves', () => {
    const tag = uniqueTag('connected-move');

    class Item extends Component {}

    Registry.register(tag, Item as any);

    cy.then(() => {
      const element = document.createElement(tag);
      const other = document.createElement('div');

      root().append(element, other);
      other.appendChild(element);

      expect(Item.connectedInstances().size).to.equal(1);
    });
  });

  it('counts instances inside shadow roots, by exact class', () => {
    const outerTag = uniqueTag('connected-outer');
    const innerTag = uniqueTag('connected-inner');
    const childTag = uniqueTag('connected-child');

    class Inner extends Component {}
    class ChildOfInner extends Inner {}

    class Outer extends ShadowComponent {
      render() {
        return `<${innerTag}></${innerTag}><${childTag}></${childTag}>`;
      }
    }

    Registry.register(innerTag, Inner as any);
    Registry.register(childTag, ChildOfInner as any);
    Registry.register(outerTag, Outer as any);

    cy.mount(outerTag);

    cy.then(() => {
      expect(Inner.connectedInstances().size).to.equal(1);
      expect(ChildOfInner.connectedInstances().size).to.equal(1);
      expect(document.querySelectorAll(innerTag).length).to.equal(0);
    });
  });
});

describe('reactive fields named like native element properties', () => {
  it('are reported once per class, naming the class', () => {
    const tag = uniqueTag('native-names');

    class Card extends Component {
      @Property() title = 'Hello';
      @State() ariaLabel = 'Card';
      @State() heading = 'fine';
    }

    Registry.register(tag, Card as any);

    const warnings = captureWarnings(() => {
      document.createElement(tag);
      document.createElement(tag);
    });

    expect(warnings).to.have.length(2);
    expect(warnings[0]).to.contain('Card: @Property() title has the name of the element\'s own `title` property');
    expect(warnings[1]).to.contain('@State() ariaLabel');
  });

  it('cover what HTMLElement.prototype has: methods and event handlers too', () => {
    const tag = uniqueTag('native-methods');

    class Panel extends Component {
      // @ts-expect-error -- the clash with HTMLElement.remove() is what's tested.
      @State() remove = false;
      @State() onclick = null;
    }

    Registry.register(tag, Panel as any);

    const warnings = captureWarnings(() => {
      document.createElement(tag);
    });

    expect(warnings.map((warning) => warning.split(' has ')[0])).to.deep.equal([
      '[Pandora] Panel: @State() remove',
      '[Pandora] Panel: @State() onclick',
    ]);
  });
});
