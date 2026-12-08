import '@testing-library/jest-dom/vitest';

// jsdom não tem IntersectionObserver (usado pelo scroll infinito).
class MockIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;
