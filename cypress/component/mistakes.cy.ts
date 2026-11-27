/**
 * Common mistakes get an error that says what went wrong and how to fix it:
 *
 *  - decorators compiled the legacy TypeScript way (`experimentalDecorators`);
 *  - a `render()` that returns something Pandora can't render.
 */
import { Attribute, Component, Listen, Register, Registry, State } from '../../src/index';
import { uniqueTag } from '../support/component';

describe('legacy decorators', () => {
  it('fail with the setting to change', () => {
    class Legacy extends Component {}

    // What `experimentalDecorators` calls: (prototype, key) and (constructor).
    const calls = [
      () => (State() as any)(Legacy.prototype, 'count'),
      () => (Attribute() as any)(Legacy.prototype, 'size'),
      () => (Listen('click') as any)(Legacy.prototype, 'onClick', {}),
      () => (Register(uniqueTag('legacy')) as any)(Legacy),
    ];

    for (const call of calls) {
      expect(call).to.throw('was called as a legacy decorator');
    }
  });
});

describe('render() results', () => {
  it('that Pandora can\'t render are reported, naming the component', () => {
    const tag = uniqueTag('render-number');
    const errors: string[] = [];

    class Count extends Component {
      @State() count = 0;

      render() {
        return this.count as unknown as string;
      }
    }

    const stop = Registry.onError((error) => {
      errors.push(error.message);
    });

    Registry.register(tag, Count as any);

    cy.then(() => {
      document.querySelector('[data-cy-root]')!.innerHTML = `<${tag}></${tag}>`;
    });

    cy.wrap(errors).should('have.length', 1).then(() => {
      stop();
      expect(errors[0]).to.contain(`<${tag}>'s render() returned a number`);
    });
  });
});
