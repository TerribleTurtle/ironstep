export type RuleSeverity = 'error' | 'warn' | 'off';

export interface RestrictedGlobalEntry {
  readonly name: string;
  readonly message: string;
}

export interface RestrictedPropertyEntry {
  readonly object?: string;
  readonly property: string;
  readonly message: string;
}

export interface RestrictedSyntaxEntry {
  readonly selector: string;
  readonly message: string;
}

export interface DeterminismRuleOptions {
  readonly severity?: RuleSeverity;
  readonly allowBrowserGlobals?: boolean;
  readonly extraRestrictedGlobals?: readonly RestrictedGlobalEntry[];
  readonly extraRestrictedProperties?: readonly RestrictedPropertyEntry[];
  readonly extraRestrictedSyntax?: readonly RestrictedSyntaxEntry[];
}

export interface DeterminismConfigOptions extends DeterminismRuleOptions {
  readonly name?: string;
  readonly files?: readonly string[];
  readonly ignores?: readonly string[];
}

export type DeterminismRulesMap = {
  'no-restricted-globals': [RuleSeverity, ...RestrictedGlobalEntry[]];
  'no-restricted-properties': [RuleSeverity, ...RestrictedPropertyEntry[]];
  'no-restricted-syntax': [RuleSeverity, ...RestrictedSyntaxEntry[]];
};

export type DeterminismFlatConfig = {
  name: string;
  files: string[];
  ignores: string[];
  rules: DeterminismRulesMap;
};

export declare const FORBIDDEN_MATH_PROPERTIES: readonly string[];
export declare const FORBIDDEN_BROWSER_GLOBALS: readonly string[];
export declare const FORBIDDEN_ASYNC_TIMER_GLOBALS: readonly string[];
export declare const FORBIDDEN_NONDETERMINISTIC_GLOBALS: readonly RestrictedGlobalEntry[];
export declare const DEFAULT_DETERMINISM_FILES: readonly string[];
export declare const DEFAULT_DETERMINISM_IGNORES: readonly string[];

export declare function createDeterminismRules(
  options?: DeterminismRuleOptions,
): DeterminismRulesMap;

export declare const determinismRules: Readonly<DeterminismRulesMap>;

export declare function createDeterminismConfig(
  options?: DeterminismConfigOptions,
): DeterminismFlatConfig;

export declare const recommended: DeterminismFlatConfig;

export default recommended;
