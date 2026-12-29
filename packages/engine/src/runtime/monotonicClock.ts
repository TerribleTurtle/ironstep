/** Monotonic millisecond clock falling back to `Date.now()` when `performance.now` is absent. */
export function defaultNowMs(): number {
  return typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}
