/**
 * Zero-dependency ESLint flat-config preset enforcing deterministic, pure simulation code
 * using standard built-in ESLint rules (`no-restricted-globals`, `no-restricted-properties`,
 * `no-restricted-syntax`).
 */

export const FORBIDDEN_MATH_PROPERTIES = Object.freeze([
  'random',
  'sin',
  'cos',
  'tan',
  'asin',
  'acos',
  'atan',
  'atan2',
  'sinh',
  'cosh',
  'tanh',
  'asinh',
  'acosh',
  'atanh',
  'pow',
  'exp',
  'expm1',
  'log',
  'log1p',
  'log2',
  'log10',
  'sqrt',
  'cbrt',
  'hypot',
  'fround',
  'f16round',
]);

export const FORBIDDEN_BROWSER_GLOBALS = Object.freeze([
  'window',
  'document',
  'localStorage',
  'sessionStorage',
  'fetch',
  'WebSocket',
  'XMLHttpRequest',
  'BroadcastChannel',
  'RTCPeerConnection',
  'RTCDataChannel',
  'navigator',
  'location',
  'history',
  'indexedDB',
]);

export const FORBIDDEN_ASYNC_TIMER_GLOBALS = Object.freeze([
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'setImmediate',
  'clearImmediate',
  'queueMicrotask',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'requestIdleCallback',
  'cancelIdleCallback',
]);

export const FORBIDDEN_NONDETERMINISTIC_GLOBALS = Object.freeze([
  {
    name: 'Date',
    message:
      'Deterministic simulation modules must use tick counters, never wall-clock Date.',
  },
  {
    name: 'performance',
    message:
      'Deterministic simulation modules must use tick counters, never wall-clock performance APIs.',
  },
  {
    name: 'JSON',
    message:
      'Deterministic simulation state must use binary serialization, never JSON.stringify() or JSON.parse().',
  },
  {
    name: 'Intl',
    message:
      'Deterministic simulation modules must never depend on host locale via Intl.',
  },
  {
    name: 'crypto',
    message:
      'Deterministic simulation modules must use a seeded PRNG, never crypto.randomUUID() or crypto.getRandomValues().',
  },
  {
    name: 'global',
    message:
      'Deterministic simulation modules must remain pure and headless (never reference Node.js host global).',
  },
  {
    name: 'process',
    message:
      'Deterministic simulation modules must not depend on Node.js process environment or clock APIs.',
  },
  {
    name: 'WeakRef',
    message:
      'Deterministic simulation modules must never depend on garbage collection timing via WeakRef.',
  },
  {
    name: 'FinalizationRegistry',
    message:
      'Deterministic simulation modules must never depend on garbage collection timing via FinalizationRegistry.',
  },
  {
    name: 'Temporal',
    message:
      'Deterministic simulation modules must use tick counters, never wall-clock Temporal APIs.',
  },
  {
    name: 'Float32Array',
    message:
      'Deterministic simulation modules must use fixed-point integer typed arrays (Int32Array/Uint32Array), never Float32Array.',
  },
  {
    name: 'Float64Array',
    message:
      'Deterministic simulation modules must use fixed-point integer typed arrays (Int32Array/Uint32Array), never Float64Array.',
  },
  {
    name: 'Promise',
    message:
      'Deterministic simulation modules must be synchronous and tick-driven (never use Promise).',
  },
]);

export const DEFAULT_DETERMINISM_FILES = Object.freeze([
  '**/sim/**/*.{js,mjs,cjs,ts,mts,cts}',
  '**/spatial/**/*.{js,mjs,cjs,ts,mts,cts}',
]);

export const DEFAULT_DETERMINISM_IGNORES = Object.freeze([
  '**/*.test.{js,mjs,cjs,ts,mts,cts}',
  '**/*.spec.{js,mjs,cjs,ts,mts,cts}',
]);

const GLOBAL_HOSTS = Object.freeze(['globalThis', 'self', 'global']);

function buildRestrictedGlobals(allowBrowserGlobals, extraRestrictedGlobals) {
  const entries = [
    ...FORBIDDEN_NONDETERMINISTIC_GLOBALS,
    ...FORBIDDEN_ASYNC_TIMER_GLOBALS.map((name) => ({
      name,
      message: `Deterministic simulation modules must be synchronous and tick-driven (never schedule async timer ${name}).`,
    })),
  ];

  if (!allowBrowserGlobals) {
    for (const name of FORBIDDEN_BROWSER_GLOBALS) {
      entries.push({
        name,
        message: `Deterministic simulation modules must remain pure and headless (never reference browser/network global ${name}).`,
      });
    }
  }

  if (Array.isArray(extraRestrictedGlobals) && extraRestrictedGlobals.length > 0) {
    entries.push(...extraRestrictedGlobals);
  }

  return entries;
}

function buildRestrictedProperties(allowBrowserGlobals, extraRestrictedProperties) {
  const entries = [
    ...FORBIDDEN_MATH_PROPERTIES.map((property) => ({
      object: 'Math',
      property,
      message:
        'Deterministic simulation modules must use fixed-point math or a seeded PRNG instead of floating-point or random Math.* APIs.',
    })),
    {
      object: 'Date',
      property: 'now',
      message:
        'Deterministic simulation modules must use tick counters, never wall-clock Date.now().',
    },
    {
      object: 'Date',
      property: 'parse',
      message:
        'Deterministic simulation modules must never call locale/runtime-sensitive Date.parse().',
    },
    {
      object: 'Date',
      property: 'UTC',
      message: 'Deterministic simulation modules must use tick counters, never Date.UTC().',
    },
    {
      object: 'performance',
      property: 'now',
      message:
        'Deterministic simulation modules must use tick counters, never performance.now().',
    },
    {
      object: 'performance',
      property: 'timeOrigin',
      message:
        'Deterministic simulation modules must not read wall-clock performance.timeOrigin.',
    },
    {
      object: 'JSON',
      property: 'stringify',
      message:
        'Deterministic simulation state must use binary serialization, never JSON.stringify().',
    },
    {
      object: 'JSON',
      property: 'parse',
      message:
        'Deterministic simulation state must use binary deserialization, never JSON.parse().',
    },
    {
      object: 'crypto',
      property: 'randomUUID',
      message:
        'Deterministic simulation modules must generate IDs from counters or a seeded PRNG, never crypto.randomUUID().',
    },
    {
      object: 'crypto',
      property: 'getRandomValues',
      message:
        'Deterministic simulation modules must use a seeded PRNG, never crypto.getRandomValues().',
    },
    {
      object: 'crypto',
      property: 'subtle',
      message:
        'Deterministic simulation modules must remain synchronous and pure (never call crypto.subtle).',
    },
  ];

  const hostBlockedProps = [
    ...FORBIDDEN_NONDETERMINISTIC_GLOBALS.map((g) => g.name),
    ...FORBIDDEN_ASYNC_TIMER_GLOBALS,
    ...(allowBrowserGlobals ? [] : FORBIDDEN_BROWSER_GLOBALS),
  ];

  for (const object of GLOBAL_HOSTS) {
    for (const property of hostBlockedProps) {
      entries.push({
        object,
        property,
        message: `Deterministic simulation modules must never access non-deterministic or host global ${object}.${property}.`,
      });
    }
  }

  if (
    Array.isArray(extraRestrictedProperties) &&
    extraRestrictedProperties.length > 0
  ) {
    entries.push(...extraRestrictedProperties);
  }

  return entries;
}

function buildRestrictedSyntax(extraRestrictedSyntax) {
  const entries = [
    {
      selector: 'NewExpression[callee.name="Date"]',
      message: 'Deterministic simulation modules must not instantiate Date.',
    },
    {
      selector: 'CallExpression[callee.name="Date"]',
      message: 'Deterministic simulation modules must not call Date().',
    },
    {
      selector: 'BinaryExpression[operator="**"]',
      message:
        'Deterministic simulation modules must use integer multiplication or fixed-point helpers instead of floating-point exponentiation (**).',
    },
    {
      selector: 'AssignmentExpression[operator="**="]',
      message:
        'Deterministic simulation modules must use integer multiplication or fixed-point helpers instead of floating-point exponentiation (**=).',
    },
    {
      selector:
        'CallExpression[callee.type="MemberExpression"][callee.computed=false][callee.property.name="sort"][arguments.length=0]',
      message:
        'Pass an explicit deterministic comparator to .sort(compareFn); unguarded .sort() uses lexicographic UTF-16 order.',
    },
    {
      selector:
        'CallExpression[callee.type="MemberExpression"][callee.computed=false][callee.property.name="toSorted"][arguments.length=0]',
      message:
        'Pass an explicit deterministic comparator to .toSorted(compareFn); unguarded .toSorted() uses lexicographic UTF-16 order.',
    },
    {
      selector:
        'CallExpression[callee.type="MemberExpression"][callee.computed=true][callee.property.value=/^(?:sort|toSorted)$/][arguments.length=0]',
      message:
        'Pass an explicit deterministic comparator to .sort()/.toSorted().',
    },
    {
      selector:
        'CallExpression[callee.type="MemberExpression"][callee.computed=false][callee.property.name=/^(?:toLocaleString|toLocaleDateString|toLocaleTimeString|toLocaleLowerCase|toLocaleUpperCase|localeCompare)$/]',
      message:
        'Deterministic simulation modules must not call locale-dependent toLocale*() or localeCompare() methods.',
    },
    {
      selector:
        ':matches(FunctionDeclaration, FunctionExpression, ArrowFunctionExpression)[async=true]',
      message:
        'Deterministic simulation modules must be synchronous and tick-driven (never use async functions).',
    },
    {
      selector: 'ForOfStatement[await=true]',
      message:
        'Deterministic simulation modules must be synchronous and tick-driven (never use for-await loops).',
    },
    {
      selector: 'ForInStatement',
      message:
        'Deterministic simulation modules must not use for..in loops (property enumeration order depends on insertion history and prototype chains).',
    },
    {
      selector: 'MemberExpression[object.name="Math"][computed=true]',
      message:
        'Deterministic simulation modules must not use computed Math[...] property access; call allowed integer Math.* methods directly.',
    },
  ];

  if (Array.isArray(extraRestrictedSyntax) && extraRestrictedSyntax.length > 0) {
    entries.push(...extraRestrictedSyntax);
  }

  return entries;
}

/**
 * Builds the raw ESLint rules map (`no-restricted-globals`, `no-restricted-properties`,
 * `no-restricted-syntax`) enforcing deterministic simulation purity.
 */
export function createDeterminismRules(options = {}) {
  const severity = options.severity ?? 'error';
  const allowBrowserGlobals = options.allowBrowserGlobals === true;

  return {
    'no-restricted-globals': [
      severity,
      ...buildRestrictedGlobals(
        allowBrowserGlobals,
        options.extraRestrictedGlobals,
      ),
    ],
    'no-restricted-properties': [
      severity,
      ...buildRestrictedProperties(
        allowBrowserGlobals,
        options.extraRestrictedProperties,
      ),
    ],
    'no-restricted-syntax': [
      severity,
      ...buildRestrictedSyntax(options.extraRestrictedSyntax),
    ],
  };
}

export const determinismRules = Object.freeze(createDeterminismRules());

/**
 * Creates a standalone ESLint flat-config entry enforcing deterministic simulation code.
 */
export function createDeterminismConfig(options = {}) {
  const name = options.name ?? 'ironstep/determinism';
  const files = options.files ?? [...DEFAULT_DETERMINISM_FILES];
  const ignores = options.ignores ?? [...DEFAULT_DETERMINISM_IGNORES];

  return {
    name,
    files: [...files],
    ignores: [...ignores],
    rules: createDeterminismRules(options),
  };
}

/** Ready-to-use default flat-config entry targeting sim directories (excluding test files). */
const recommendedConfig = createDeterminismConfig();
Object.freeze(recommendedConfig.files);
Object.freeze(recommendedConfig.ignores);
for (const ruleEntry of Object.values(recommendedConfig.rules)) {
  Object.freeze(ruleEntry);
}
Object.freeze(recommendedConfig.rules);
export const recommended = Object.freeze(recommendedConfig);

export default recommended;
