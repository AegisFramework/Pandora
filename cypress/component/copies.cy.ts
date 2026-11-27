/**
 * Two copies of Pandora on one page each have their own Registry. The first
 * copy registers itself on `globalThis`; a different one reports both
 * versions on the console.
 */
import { VERSION } from '../../src/index';
import Registry, { registerCopy } from '../../src/Registry';

const captureErrors = (run: () => void): string[] => {
  const errors: string[] = [];
  const originalError = console.error;

  console.error = (...parts: unknown[]) => {
    errors.push(parts.map(String).join(' '));
  };

  try {
    run();
  } finally {
    console.error = originalError;
  }

  return errors;
};

describe('a second copy of Pandora', () => {
  it('is reported with both versions', () => {
    const scope = {};
    let results: boolean[] = [];

    const errors = captureErrors(() => {
      results = [registerCopy(Registry, '0.7.0', scope), registerCopy({}, '0.6.3', scope)];
    });

    expect(results).to.deep.equal([true, false]);
    expect(errors).to.have.length(1);
    expect(errors[0]).to.contain('Two copies of @aegis-framework/pandora are loaded (the first is version 0.7.0, this one is version 0.6.3)');
  });

  it('is not reported when the same copy registers again', () => {
    const scope = {};

    const errors = captureErrors(() => {
      registerCopy(Registry, '0.7.0', scope);
      registerCopy(Registry, '0.7.0', scope);
    });

    expect(errors).to.deep.equal([]);
  });

  it('this copy registered itself when it loaded', () => {
    const registered = (globalThis as Record<symbol, { registry: unknown; version: string }>)[Symbol.for('@aegis-framework/pandora')];

    expect(registered.registry).to.equal(Registry);
    expect(registered.version).to.equal(VERSION);
  });
});
