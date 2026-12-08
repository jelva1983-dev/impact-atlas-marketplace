import ts from "typescript";

// Small, source-independent contracts for public APIs that produce callable
// values. Unknown exports and unspecified return values stay opaque.
const translator = `
interface Translator {
  (key: string, values?: unknown, formats?: unknown): string;
  has(key: string): boolean;
  markup(key: string, values?: unknown, formats?: unknown): string;
  rich(key: string, values?: unknown, formats?: unknown): unknown;
  raw(key: string): unknown;
}`;

const hooks = `
type Setter<S> = (action: S | ((previous: S) => S)) => void;
interface TransitionStart {
  (action: () => void | Promise<void>): void;
}
interface ReactEvent<T> {
  readonly currentTarget: EventTarget & T;
  readonly target: EventTarget;
  readonly defaultPrevented: boolean;
  preventDefault(): void;
  isDefaultPrevented(): boolean;
  stopPropagation(): void;
  isPropagationStopped(): boolean;
}
interface ReactChangeEvent<T> extends ReactEvent<T> {
  readonly target: EventTarget & T;
}
interface ReactKeyEvent<T> extends ReactEvent<T> {
  readonly key: string;
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
}
interface ReactPointerEvent<T> extends ReactEvent<T> {
  readonly button: number;
  readonly clientX: number;
  readonly clientY: number;
}
export type SyntheticEvent<T = Element> = ReactEvent<T>;
export type FormEvent<T = Element> = ReactEvent<T>;
export type ChangeEvent<T = Element> = ReactChangeEvent<T>;
export type KeyboardEvent<T = Element> = ReactKeyEvent<T>;
export type MouseEvent<T = Element> = ReactPointerEvent<T>;
export type PointerEvent<T = Element> = ReactPointerEvent<T>;
export type FocusEvent<T = Element> = ReactEvent<T>;
export function useState<S>(initial: S | (() => S)): [S, Setter<S>];
export function useState<S = undefined>(): [S | undefined, Setter<S | undefined>];
interface ReactContext<T> {
  readonly Provider: (props: { value: T; children?: unknown }) => unknown;
}
export function createContext<T>(defaultValue: T): ReactContext<T>;
export function useContext<T>(context: ReactContext<T>): T;
export function useMemo<T>(calculate: () => T, dependencies: readonly unknown[]): T;
export function useCallback<T extends (...args: never[]) => unknown>(callback: T, dependencies: readonly unknown[]): T;
export function useRef<T>(initial: T): { current: T };
export function useRef<T>(initial: T | null): { current: T | null };
export function useTransition(): [pending: boolean, startTransition: TransitionStart];
export const startTransition: TransitionStart;
declare const React: {
  useState: typeof useState; useMemo: typeof useMemo;
  createContext: typeof createContext; useContext: typeof useContext;
  useCallback: typeof useCallback; useRef: typeof useRef;
  useTransition: typeof useTransition; startTransition: typeof startTransition;
};
declare namespace React {
  export type SyntheticEvent<T = Element> = ReactEvent<T>;
  export type FormEvent<T = Element> = ReactEvent<T>;
  export type ChangeEvent<T = Element> = ReactChangeEvent<T>;
  export type KeyboardEvent<T = Element> = ReactKeyEvent<T>;
  export type MouseEvent<T = Element> = ReactPointerEvent<T>;
  export type PointerEvent<T = Element> = ReactPointerEvent<T>;
  export type FocusEvent<T = Element> = ReactEvent<T>;
}
export default React;
`;

const packageExportNames = new Map<string, ReadonlyMap<string, boolean>>();

/** Named declarations covered by the bundled contract. This is a partial export map. */
export function knownPackageExports(specifier: string): ReadonlyMap<string, boolean> | undefined {
  const contract = packageTypeContracts.get(specifier);
  if (contract === undefined) return undefined;
  const cached = packageExportNames.get(specifier);
  if (cached !== undefined) return cached;
  const source = ts.createSourceFile("package-contract.d.ts", contract.text, ts.ScriptTarget.Latest, false);
  const locals = new Map<string, boolean>();
  const exports = new Map<string, boolean>();
  for (const statement of source.statements) {
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    const exported = modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
    const isDefault = modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword) === true;
    const declarations = ts.isVariableStatement(statement) ? statement.declarationList.declarations
      : ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement) || ts.isImportEqualsDeclaration(statement)
        ? [statement] : [];
    for (const declaration of declarations) {
      const name = declaration.name;
      if (name === undefined || !ts.isIdentifier(name)) continue;
      const typeOnly = ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration) ||
        (ts.isImportEqualsDeclaration(declaration) && declaration.isTypeOnly);
      locals.set(name.text, typeOnly && locals.get(name.text) !== false);
      if (exported && !isDefault) exports.set(name.text, typeOnly && exports.get(name.text) !== false);
    }
  }
  for (const statement of source.statements) {
    if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier !== undefined ||
        statement.exportClause === undefined || !ts.isNamedExports(statement.exportClause)) continue;
    for (const item of statement.exportClause.elements) {
      if (item.name.text === "default") continue;
      const local = locals.get((item.propertyName ?? item.name).text);
      if (local !== undefined) exports.set(item.name.text, statement.isTypeOnly || item.isTypeOnly || local);
    }
  }
  packageExportNames.set(specifier, exports);
  return exports;
}

const nextHeaders = `
interface RequestHeaders {
  get(name: string): string | null;
  has(name: string): boolean;
  entries(): IterableIterator<[string, string]>;
  keys(): IterableIterator<string>;
  values(): IterableIterator<string>;
  getSetCookie(): string[];
  [Symbol.iterator](): IterableIterator<[string, string]>;
}
interface RequestCookie { readonly name: string; readonly value: string }
interface RequestCookies {
  get(name: string): RequestCookie | undefined;
  getAll(name?: string): RequestCookie[];
  has(name: string): boolean;
  set(name: string, value: string, options?: unknown): this;
  delete(name: string): this;
  toString(): string;
}
export function headers(): Promise<RequestHeaders>;
export function cookies(): Promise<RequestCookies>;
`;

const nextNavigation = `
interface RouterOptions { readonly scroll?: boolean }
interface Router {
  push(href: string, options?: RouterOptions): void;
  replace(href: string, options?: RouterOptions): void;
  prefetch(href: string, options?: { onInvalidate?: () => void }): void;
  refresh(): void;
  back(): void;
  forward(): void;
}
interface SearchParams {
  get(name: string): string | null;
  getAll(name: string): string[];
  has(name: string, value?: string): boolean;
  forEach(callback: (value: string, key: string, params: SearchParams) => void, thisArg?: unknown): void;
  entries(): IterableIterator<[string, string]>;
  keys(): IterableIterator<string>;
  values(): IterableIterator<string>;
  toString(): string;
  [Symbol.iterator](): IterableIterator<[string, string]>;
}
export function useRouter(): Router;
export function usePathname(): string | null;
export function useSearchParams(): SearchParams | null;
export function useParams<T extends Record<string, string | string[]> = Record<string, string | string[]>>(): T;
`;

const nextServer = `
export class NextRequest extends Request {
  readonly nextUrl: URL;
}
interface NextOptions extends ResponseInit {
  request?: { headers?: Headers };
}
export class NextResponse<T = unknown> extends Response {
  static json<T>(body: T, init?: ResponseInit): NextResponse<T>;
  static redirect(url: string | URL, init?: number | ResponseInit): NextResponse;
  static rewrite(destination: string | URL, init?: NextOptions): NextResponse;
  static next(init?: NextOptions): NextResponse;
}
`;

const locatorFactories = `
  locator(selector: string, options?: unknown): Locator;
  getByRole(role: string, options?: unknown): Locator;
  getByText(text: string | RegExp, options?: unknown): Locator;
  getByLabel(text: string | RegExp, options?: unknown): Locator;
  getByPlaceholder(text: string | RegExp, options?: unknown): Locator;
  getByAltText(text: string | RegExp, options?: unknown): Locator;
  getByTitle(text: string | RegExp, options?: unknown): Locator;
  getByTestId(id: string | RegExp): Locator;
`;
const playwrightRuntime = `
type URLMatcher = string | RegExp | ((url: URL) => boolean);
type RouteHandler = (route: Route, request: Request) => unknown;
type BrowserFunction<Arg> = string | ((arg: Arg) => unknown);
type Screenshot = import("node:buffer").Buffer;
interface Box { x: number; y: number; width: number; height: number; }

export interface Request {
  url(): string;
  method(): string;
  resourceType(): string;
  postData(): string | null;
  headers(): Record<string, string>;
}
export interface Response {
  url(): string;
  status(): number;
  ok(): boolean;
  json(): Promise<unknown>;
  text(): Promise<string>;
  request(): Request;
}
export interface Route {
  request(): Request;
  abort(errorCode?: string): Promise<void>;
  continue(options?: unknown): Promise<void>;
  fulfill(options?: unknown): Promise<void>;
  fallback(options?: unknown): Promise<void>;
}
export interface APIResponse {
  url(): string;
  status(): number;
  ok(): boolean;
  json(): Promise<unknown>;
  text(): Promise<string>;
}
export interface APIRequestContext {
  get(url: string, options?: unknown): Promise<APIResponse>;
  post(url: string, options?: unknown): Promise<APIResponse>;
}
export interface Keyboard {
  press(key: string, options?: unknown): Promise<void>;
}
export interface Frame {
  ${locatorFactories}
  name(): string;
  url(): string;
}
type PageEvents = {
  console: ConsoleMessage;
  pageerror: Error;
  request: Request;
  requestfailed: Request;
  response: Response;
};
export interface ConsoleMessage {
  text(): string;
  type(): string;
}

export interface Locator {
  ${locatorFactories}
  first(): Locator; last(): Locator; nth(index: number): Locator;
  filter(options?: unknown): Locator; and(other: Locator): Locator; or(other: Locator): Locator;
  click(options?: unknown): Promise<void>; fill(value: string, options?: unknown): Promise<void>;
  press(key: string, options?: unknown): Promise<void>; check(options?: unknown): Promise<void>;
  uncheck(options?: unknown): Promise<void>; hover(options?: unknown): Promise<void>;
  waitFor(options?: unknown): Promise<void>; count(): Promise<number>; isVisible(): Promise<boolean>;
  isEnabled(options?: unknown): Promise<boolean>; inputValue(options?: unknown): Promise<string>;
  textContent(options?: unknown): Promise<string | null>; innerText(options?: unknown): Promise<string>;
  all(): Promise<Locator[]>; allTextContents(): Promise<string[]>;
  getAttribute(name: string, options?: unknown): Promise<string | null>;
  boundingBox(options?: unknown): Promise<Box | null>;
  evaluate(pageFunction: BrowserFunction<Element>): Promise<unknown>;
  evaluate<Arg>(pageFunction: string | ((element: Element, arg: Arg) => unknown), arg: Arg): Promise<unknown>;
  screenshot(options?: unknown): Promise<Screenshot>;
}
export interface Page {
  ${locatorFactories}
  readonly keyboard: Keyboard;
  readonly request: APIRequestContext;
  click(selector: string, options?: unknown): Promise<void>;
  dblclick(selector: string, options?: unknown): Promise<void>;
  fill(selector: string, value: string, options?: unknown): Promise<void>;
  press(selector: string, key: string, options?: unknown): Promise<void>;
  check(selector: string, options?: unknown): Promise<void>;
  uncheck(selector: string, options?: unknown): Promise<void>;
  hover(selector: string, options?: unknown): Promise<void>;
  selectOption(selector: string, value: unknown, options?: unknown): Promise<string[]>;
  waitForSelector(selector: string, options?: unknown): Promise<unknown>;
  waitForTimeout(timeout: number): Promise<void>;
  reload(options?: unknown): Promise<unknown>;
  close(options?: unknown): Promise<void>;
  context(): BrowserContext;
  goto(url: string, options?: unknown): Promise<Response | null>;
  waitForURL(url: URLMatcher, options?: unknown): Promise<void>;
  waitForLoadState(state?: string, options?: unknown): Promise<void>;
  title(): Promise<string>; content(): Promise<string>; url(): string;
  textContent(selector: string, options?: unknown): Promise<string | null>;
  getAttribute(selector: string, name: string, options?: unknown): Promise<string | null>;
  evaluate(pageFunction: BrowserFunction<void>): Promise<unknown>;
  evaluate<Arg>(pageFunction: BrowserFunction<Arg>, arg: Arg): Promise<unknown>;
  waitForFunction<Arg = undefined>(pageFunction: BrowserFunction<Arg>, arg?: Arg, options?: unknown): Promise<unknown>;
  route(url: URLMatcher, handler: RouteHandler, options?: unknown): Promise<void>;
  on<Event extends keyof PageEvents>(event: Event, listener: (value: PageEvents[Event]) => void): this;
  screenshot(options?: unknown): Promise<Screenshot>;
  setViewportSize(viewportSize: { width: number; height: number }): Promise<void>;
  frames(): Frame[];
  mainFrame(): Frame;
}
interface Cookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
}
type CookieInput = { name: string; value: string } & Partial<Cookie> & { url?: string };
export interface BrowserContext {
  readonly request: APIRequestContext;
  newPage(): Promise<Page>;
  pages(): Page[];
  setOffline(offline: boolean): Promise<void>;
  route(url: URLMatcher, handler: RouteHandler, options?: unknown): Promise<void>;
  addCookies(cookies: readonly CookieInput[]): Promise<void>;
  cookies(urls?: string | string[]): Promise<Cookie[]>;
  storageState(options?: unknown): Promise<{ cookies: Cookie[]; origins: unknown[] }>;
  close(options?: unknown): Promise<void>;
}
export interface Browser {
  newPage(options?: unknown): Promise<Page>;
  newContext(options?: unknown): Promise<BrowserContext>;
  contexts(): BrowserContext[];
  close(options?: unknown): Promise<void>;
}
interface BrowserType { launch(options?: unknown): Promise<Browser>; }
export const chromium: BrowserType;
export const firefox: BrowserType;
export const webkit: BrowserType;
`;

const playwright = playwrightRuntime + `
type TestBody = (fixtures: { page: Page; context: BrowserContext; browser: Browser }, info: unknown) => unknown;
interface Test {
  (title: string, body: TestBody): void;
  (title: string, details: unknown, body: TestBody): void;
  beforeEach(body: TestBody): void; beforeEach(title: string, body: TestBody): void;
  afterEach(body: TestBody): void; afterEach(title: string, body: TestBody): void;
  only(title: string, body: TestBody): void;
  skip(title: string, body: TestBody): void;
}
export const test: Test;
interface GenericAssertions {
  toBe(expected: unknown): void;
  toEqual(expected: unknown): void;
  toStrictEqual(expected: unknown): void;
  toContain(expected: unknown): void;
  toHaveLength(expected: number): void;
  toBeGreaterThan(expected: number | bigint): void;
  toBeTruthy(): void;
  toBeFalsy(): void;
  toBeDefined(): void;
  toBeUndefined(): void;
  toMatch(expected: string | RegExp): void;
}
interface LocatorAssertions {
  toBeAttached(options?: unknown): Promise<void>;
  toBeVisible(options?: unknown): Promise<void>;
  toBeHidden(options?: unknown): Promise<void>;
  toBeEnabled(options?: unknown): Promise<void>;
  toBeDisabled(options?: unknown): Promise<void>;
  toBeChecked(options?: unknown): Promise<void>;
  toBeEditable(options?: unknown): Promise<void>;
  toBeFocused(options?: unknown): Promise<void>;
  toBeEmpty(options?: unknown): Promise<void>;
  toHaveCount(expected: number, options?: unknown): Promise<void>;
  toHaveText(expected: unknown, options?: unknown): Promise<void>;
  toContainText(expected: unknown, options?: unknown): Promise<void>;
  toHaveValue(expected: string | RegExp, options?: unknown): Promise<void>;
  toHaveAttribute(name: string, expected?: unknown, options?: unknown): Promise<void>;
  toHaveClass(expected: unknown, options?: unknown): Promise<void>;
  toHaveScreenshot(nameOrOptions?: string | string[] | object, options?: object): Promise<void>;
}
interface PageAssertions {
  toHaveURL(expected: unknown, options?: unknown): Promise<void>;
  toHaveTitle(expected: string | RegExp, options?: unknown): Promise<void>;
  toHaveScreenshot(nameOrOptions?: string | string[] | object, options?: object): Promise<void>;
}
type AvailableAssertions<T> = GenericAssertions &
  (0 extends 1 & T ? unknown : [T] extends [Locator] ? LocatorAssertions :
    [T] extends [Page] ? PageAssertions : unknown);
type Assertions<T> = AvailableAssertions<T> & { readonly not: AvailableAssertions<T> };
interface Expect {
  <T>(actual: T, message?: string): Assertions<T>;
  soft<T>(actual: T, message?: string): Assertions<T>;
}
export const expect: Expect;
`;

const mockMethods = [
  "mockImplementation", "mockImplementationOnce", "mockName", "mockReturnThis",
  "mockReturnValue", "mockReturnValueOnce", "mockResolvedValue", "mockResolvedValueOnce",
  "mockRejectedValue", "mockRejectedValueOnce", "mockClear", "mockReset", "mockRestore"
];
export const mockMemberNames: ReadonlySet<string> = new Set([...mockMethods, "getMockName", "getMockImplementation"]);
export const fluentMockMemberNames: ReadonlySet<string> = new Set(mockMethods.filter((name) => name !== "mockRestore"));

const mockContract = `
interface MockFunction {
  (...args: unknown[]): unknown;
  ${mockMethods.map((name) => `${name}(...args: unknown[]): ${name === "mockRestore" ? "void" : "MockFunction"};`).join("\n")}
  getMockName(): string;
  getMockImplementation(): ((...args: unknown[]) => unknown) | undefined;
}
interface MockApi {
  fn<T = unknown>(implementation?: T): MockFunction;
  spyOn<T extends object>(object: T, member: keyof T, access?: "get" | "set"): MockFunction;
}
`;

const jestMatchers = [
  "toBe", "toEqual", "toStrictEqual", "toBeDefined", "toBeUndefined", "toBeNull",
  "toBeTruthy", "toBeFalsy", "toBeNaN", "toBeGreaterThan", "toBeGreaterThanOrEqual",
  "toBeLessThan", "toBeLessThanOrEqual", "toBeCloseTo", "toBeInstanceOf",
  "toContain", "toContainEqual", "toHaveLength", "toHaveProperty", "toMatch",
  "toMatchObject", "toHaveBeenCalled", "toHaveBeenCalledTimes", "toHaveBeenCalledWith",
  "toHaveBeenLastCalledWith", "toHaveBeenNthCalledWith", "toHaveReturned", "toThrow",
  "toMatchSnapshot", "toMatchInlineSnapshot"
];
export const builtinJestMatchers: ReadonlySet<string> = new Set(jestMatchers);
export const builtinVitestMatchers: ReadonlySet<string> = new Set([...jestMatchers, "toSatisfy"]);
const jestContract = mockContract + `
declare const jest: MockApi;
declare namespace jest {
  export type Mock<T = unknown> = MockFunction;
  export type MockedFunction<T> = T & MockFunction;
}
export { jest };
export function beforeEach(hook: () => unknown, timeout?: number): void;
export function describe(name: string, definition: () => void): void;
export function test(name: string, body: () => unknown, timeout?: number): void;
export const it: typeof test;
interface Matchers<Result> {
  ${jestMatchers.map((name) => `${name}(...args: unknown[]): Result;`).join("\n")}
  readonly not: Matchers<Result>;
}
export function expect(value: unknown): Matchers<void> & {
  readonly rejects: Matchers<Promise<void>>;
  readonly resolves: Matchers<Promise<void>>;
};
`;

// Keep column and RPC result types opaque without the consumer's database
// schema. This contract identifies package calls and the shape of row lists.
const postgrestFilters = [
  "eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "is", "in",
  "contains", "containedBy", "overlaps", "match", "not", "or", "filter"
];
const postgrest = `
type Row = Record<string, unknown>;
interface QueryError {
  readonly message: string;
  readonly code?: string;
  readonly details?: string | null;
  readonly hint?: string | null;
}
type Response<T> =
  | { readonly data: T; readonly error: null; readonly count: number | null }
  | { readonly data: null; readonly error: QueryError; readonly count: null };
interface Query<T, Selection = T> {
  ${postgrestFilters.map((name) => `${name}(...args: unknown[]): Query<T, Selection>;`).join("\n")}
  select(columns?: string): Query<Selection>;
  order(column: string, options?: unknown): Query<T, Selection>;
  limit(count: number, options?: unknown): Query<T, Selection>;
  range(from: number, to: number, options?: unknown): Query<T, Selection>;
  single(): Query<T extends readonly (infer R)[] ? R : unknown>;
  maybeSingle(): Query<T extends readonly (infer R)[] ? R | null : unknown>;
  throwOnError(): Query<T, Selection>;
  returns<Result>(): Query<unknown, Selection>;
  then<Ok = Response<T>, Fail = never>(
    success?: ((response: Response<T>) => Ok | PromiseLike<Ok>) | null,
    failure?: ((error: unknown) => Fail | PromiseLike<Fail>) | null
  ): PromiseLike<Ok | Fail>;
}
interface RelationQuery {
  select(columns?: string, options?: unknown): Query<Row[]>;
  insert(values: unknown, options?: unknown): Query<null, Row[]>;
  upsert(values: unknown, options?: unknown): Query<null, Row[]>;
  update(values: unknown, options?: unknown): Query<null, Row[]>;
  delete(options?: unknown): Query<null, Row[]>;
}
interface DatabaseApi {
  from(name: string): RelationQuery;
  rpc(name: string, args?: unknown, options?: unknown): Query<unknown>;
}
interface AuthUser {
  readonly id: string;
  readonly email?: string;
  readonly phone?: string;
}
interface AuthSession { readonly user: AuthUser; }
interface ClientAuthError { readonly message: string; readonly code?: string; readonly status?: number; }
type AuthResult<Success, Failure> =
  | { readonly data: Success; readonly error: null }
  | { readonly data: Failure; readonly error: ClientAuthError };
type UserResult = AuthResult<{user: AuthUser}, {user: null}>;
type SessionResult = AuthResult<{session: AuthSession | null}, {session: null}>;
type SignInResult = AuthResult<{session: AuthSession; user: AuthUser}, {session: null; user: null}>;
interface AdminAuth {
  listUsers(options?: {page?: number; perPage?: number}):
    Promise<AuthResult<{users: AuthUser[]}, {users: []}>>;
  getUserById(id: string): Promise<UserResult>;
  createUser(attributes: unknown): Promise<UserResult>;
  updateUserById(id: string, attributes: unknown): Promise<UserResult>;
  deleteUser(id: string, shouldSoftDelete?: boolean): Promise<UserResult>;
}
interface AuthApi {
  readonly admin: AdminAuth;
  signInWithPassword(credentials: unknown): Promise<SignInResult>;
  getUser(jwt?: string): Promise<UserResult>;
  getSession(): Promise<SessionResult>;
  signOut(options?: unknown): Promise<{error: ClientAuthError | null}>;
}
interface Client extends DatabaseApi {
  readonly auth: AuthApi;
  schema(name: string): DatabaseApi;
}
`;

const decimal = `
export class Decimal {
  constructor(value: Decimal.Value);
  ${["plus", "add", "minus", "sub", "times", "mul", "dividedBy", "div", "mod", "pow"]
    .map((method) => `${method}(value: Decimal.Value): Decimal;`).join("\n")}
  ${["abs", "neg", "negated", "round", "floor", "ceil", "trunc"]
    .map((method) => `${method}(): Decimal;`).join("\n")}
  ${["eq", "equals", "gt", "gte", "lt", "lte", "greaterThan", "greaterThanOrEqualTo", "lessThan", "lessThanOrEqualTo"]
    .map((method) => `${method}(value: Decimal.Value): boolean;`).join("\n")}
  ${["isZero", "isNegative", "isPositive", "isNaN", "isFinite", "isInteger"]
    .map((method) => `${method}(): boolean;`).join("\n")}
  comparedTo(value: Decimal.Value): number;
  dp(): number;
  toDecimalPlaces(places?: number, rounding?: Decimal.Rounding): Decimal;
  toDP(places?: number, rounding?: Decimal.Rounding): Decimal;
  toNumber(): number;
  toFixed(places?: number, rounding?: Decimal.Rounding): string;
  toString(): string;
  static max(...values: Decimal.Value[]): Decimal;
  static min(...values: Decimal.Value[]): Decimal;
  static sum(...values: Decimal.Value[]): Decimal;
  static isDecimal(value: unknown): value is Decimal;
  static readonly ROUND_HALF_UP: 4;
}
export namespace Decimal {
  export type Value = string | number | bigint | Decimal;
  export type Rounding = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
}
export default Decimal;
`;

const zodFactories = ["object", "string", "number", "boolean", "date", "unknown", "literal", "enum",
  "array", "record", "union", "coerce", "discriminatedUnion"];
const zod = (version?: 3 | 4) => `
interface ValidationIssue {
  readonly path: readonly PropertyKey[];
  readonly message: string;
}
interface ValidationError<T> {
  readonly issues: readonly ${version ? "ValidationIssue" : "unknown"}[];
  ${version === 3 ? "readonly errors: readonly ValidationIssue[];" : ""}
  flatten(): { formErrors: string[]; fieldErrors: Partial<Record<keyof T, string[]>> };
}
interface RefinementContext {
  addIssue(issue: { code: string; path?: readonly (string | number)[]; message?: string; [key: string]: unknown }): void;
}
type ParseResult<T> = { success: true; data: T } | { success: false; error: ValidationError<T> };
interface Schema<T> {
  describe(description: string): this;
  parse(value: unknown, options?: unknown): T;
  parseAsync(value: unknown, options?: unknown): Promise<T>;
  safeParse(value: unknown, options?: unknown): ParseResult<T>;
  safeParseAsync(value: unknown, options?: unknown): Promise<ParseResult<T>>;
  optional(): Schema<T | undefined>;
  nullable(): Schema<T | null>;
  nullish(): Schema<T | undefined | null>;
  default(value: Exclude<T, undefined> | (() => Exclude<T, undefined>)): Schema<Exclude<T, undefined>>;
  array(): ArraySchema<T>;
  transform<U>(convert: (value: T, context: RefinementContext) => U | Promise<U>): Schema<Awaited<U>>;
  refine(check: (value: T) => unknown, options?: unknown): Schema<T>;
  superRefine(check: (value: T, context: RefinementContext) => void | Promise<void>): Schema<T>;
}
interface ArraySchema<T> extends Schema<T[]> {
  min(count: number, options?: unknown): this;
  max(count: number, options?: unknown): this;
  nonempty(options?: unknown): this;
}
interface StringSchema extends Schema<string> {
  trim(): this;
  toLowerCase(): this;
  toUpperCase(): this;
  min(length: number, options?: unknown): this;
  max(length: number, options?: unknown): this;
  length(length: number, options?: unknown): this;
  regex(pattern: RegExp, options?: unknown): this;
  email(options?: unknown): this;
  url(options?: unknown): this;
  uuid(options?: unknown): this;
  datetime(options?: unknown): this;
  nonempty(options?: unknown): this;
}
interface NumberSchema extends Schema<number> {
  min(value: number, options?: unknown): this;
  max(value: number, options?: unknown): this;
  int(options?: unknown): this;
  finite(options?: unknown): this;
  safe(options?: unknown): this;
  positive(options?: unknown): this;
  nonnegative(options?: unknown): this;
}
interface EnumSchema<T extends string> extends Schema<T> {
  exclude<const V extends readonly T[]>(values: V, options?: unknown): EnumSchema<Exclude<T, V[number]>>;
  extract<const V extends readonly T[]>(values: V, options?: unknown): EnumSchema<V[number]>;
}
type Shape = Record<string, Schema<unknown>>;
type Output<S> = S extends Schema<infer T> ? T : unknown;
type OptionalKeys<S extends Shape> = { [K in keyof S]-?: undefined extends Output<S[K]> ? K : never }[keyof S];
type ObjectOutput<S extends Shape> =
  { [K in Exclude<keyof S, OptionalKeys<S>>]: Output<S[K]> } &
  { [K in OptionalKeys<S>]?: Output<S[K]> };
interface ObjectSchema<S extends Shape> extends Schema<ObjectOutput<S>> {
  readonly shape: S;
  extend<A extends Shape>(shape: A): ObjectSchema<Omit<S, keyof A> & A>;
  partial(): ObjectSchema<{ [K in keyof S]: Schema<Output<S[K]> | undefined> }>;
  strict(options?: unknown): this;
  strip(): this;
}
export const z: {
  ${version === 4 ? `int(options?: unknown): NumberSchema;
  looseObject<const S extends Shape>(shape: S, options?: unknown): ObjectSchema<S>;` : ""}
  object<const S extends Shape>(shape: S, options?: unknown): ObjectSchema<S>;
  string(options?: unknown): StringSchema;
  number(options?: unknown): NumberSchema;
  boolean(options?: unknown): Schema<boolean>;
  date(options?: unknown): Schema<Date>;
  unknown(): Schema<unknown>;
  literal<const T extends string | number | boolean | bigint | null | undefined>(value: T): Schema<T>;
  enum<const T extends readonly [string, ...string[]]>(values: T, options?: unknown): EnumSchema<T[number]>;
  array<T>(element: Schema<T>, options?: unknown): ArraySchema<T>;
  record<K extends PropertyKey, V>(key: Schema<K>, value: Schema<V>, options?: unknown): Schema<Partial<Record<K, V>>>;
  union<const S extends readonly [Schema<unknown>, Schema<unknown>, ...Schema<unknown>[]]>(schemas: S): Schema<Output<S[number]>>;
  discriminatedUnion<const S extends readonly [ObjectSchema<Shape>, ...ObjectSchema<Shape>[]]>(key: string, schemas: S): Schema<Output<S[number]>>;
  coerce: { string(options?: unknown): StringSchema; number(options?: unknown): NumberSchema;
    boolean(options?: unknown): Schema<boolean>; date(options?: unknown): Schema<Date> };
};
export namespace z {
  export type infer<S> = Output<S>;
  export type ZodType<T = unknown> = Schema<T>;
  export type ZodTypeAny = Schema<unknown>;
}
${(version === 4 ? [...zodFactories, "int", "looseObject"] : zodFactories).map(name =>
  `declare const factory_${name}: typeof z.${name}; export { factory_${name} as ${name} };`).join("\n")}
export default z;
`;

const reactHookForm = `
type Fields = Record<string, unknown>;
interface UseFormReturn<T> {
  watch(): T;
  watch<K extends keyof T>(name: K, defaultValue?: T[K]): T[K];
  watch(names: readonly string[], defaults?: Partial<T>): unknown[];
  getValues(): T;
  getValues<K extends keyof T>(name: K): T[K];
  register(name: string, options?: unknown): unknown;
  setValue(name: string, value: unknown, options?: unknown): void;
  reset(values?: Partial<T>, options?: unknown): void;
  resetField(name: string, options?: unknown): void;
  clearErrors(name?: string | readonly string[]): void;
  setError(name: string, error: unknown, options?: unknown): void;
  trigger(name?: string | readonly string[], options?: unknown): Promise<boolean>;
  handleSubmit(onValid: (values: T, event?: unknown) => unknown, onInvalid?: unknown): (event?: unknown) => Promise<void>;
}
export function useForm<T = Fields, Context = unknown, Output = T>(options?: unknown): UseFormReturn<T>;
export function useFormContext<T = Fields, Context = unknown, Output = T>(): UseFormReturn<T>;
`;

// A default import supplies both constructors and qualified TypeScript types.
const pg = `
declare namespace pg {
  type Row = Record<string, unknown>;
  interface QueryResult<R = Row> {
    readonly rows: R[];
    readonly rowCount: number | null;
    readonly command: string;
  }
  interface QueryConfig {
    text: string;
    values?: readonly unknown[];
    name?: string;
    rowMode?: "array";
  }
  type QueryCallback<R> = (error: Error | null, result: QueryResult<R>) => void;
  interface QueryRunner {
    query<R = Row>(command: string | QueryConfig, values?: readonly unknown[]): Promise<QueryResult<R>>;
    query<R = Row>(command: string | QueryConfig, callback: QueryCallback<R>): void;
    query<R = Row>(command: string | QueryConfig, values: readonly unknown[], callback: QueryCallback<R>): void;
  }
  class Client implements QueryRunner {
    constructor(config?: string | object);
    query: QueryRunner["query"];
    connect(): Promise<void>;
    connect(callback: (error: Error | null) => void): void;
    end(): Promise<void>;
    end(callback: (error: Error | null) => void): void;
  }
  interface PoolClient extends Client {
    release(error?: Error | boolean): void;
  }
  class Pool implements QueryRunner {
    constructor(config?: object);
    query: QueryRunner["query"];
    connect(): Promise<PoolClient>;
    connect(callback: (error: Error | null, client: PoolClient, release: PoolClient["release"]) => void): void;
    end(): Promise<void>;
    end(callback: (error: Error | null) => void): void;
  }
}
export default pg;
export import Client = pg.Client;
export import Pool = pg.Pool;
export type PoolClient = pg.PoolClient;
export type QueryResult<R = Record<string, unknown>> = pg.QueryResult<R>;
export type QueryConfig = pg.QueryConfig;
`;


const testingLibraryQueries = ["Role", "LabelText", "PlaceholderText", "Text",
  "DisplayValue", "AltText", "Title", "TestId"] as const;

function testingLibraryQueryContract(bound: boolean): string {
  const queryKinds = [
    ["getBy", "T"], ["getAllBy", "T[]"], ["queryBy", "T | null"],
    ["queryAllBy", "T[]"], ["findBy", "Promise<T>"], ["findAllBy", "Promise<T[]>"]
  ];
  return queryKinds.flatMap(([kind, result]) => testingLibraryQueries.map((query) => {
    const head = bound ? "" : "container: HTMLElement, ";
    return `${bound ? "" : "export function "}${kind}${query}<T extends HTMLElement = HTMLElement>(${head}match: unknown, options?: unknown, wait?: unknown): ${result};`;
  })).join("\n");
}
const testingLibraryDom = [
  "interface BoundQueries {", testingLibraryQueryContract(true), "}",
  testingLibraryQueryContract(false),
  `export const screen: BoundQueries & { debug: (...args: unknown[]) => void; logTestingPlaygroundURL: (element?: HTMLElement) => string };
  export function within(container: HTMLElement, queries: object): {};
  export function within(container: HTMLElement): BoundQueries;
  export {within as getQueriesForElement};
  export function waitFor<T>(action: () => T | Promise<T>, options?: unknown): Promise<T>;
  export function waitForElementToBeRemoved(get: (() => Element | Element[] | null) | Element | Element[], options?: unknown): Promise<void>;
  export const fireEvent: ((element: Element, event: Event) => boolean) & {
    click(element: Element, init?: unknown): boolean;
    change(element: Element, init?: unknown): boolean;
    input(element: Element, init?: unknown): boolean;
    submit(element: Element, init?: unknown): boolean;
    keyDown(element: Element, init?: unknown): boolean;
    keyUp(element: Element, init?: unknown): boolean;
    focus(element: Element, init?: unknown): boolean;
    blur(element: Element, init?: unknown): boolean;
  };`
].join("\n");

const testingLibraryReact = testingLibraryDom + `
  interface RenderControls {
    readonly container: HTMLElement;
    readonly baseElement: HTMLElement;
    rerender(ui: unknown): void;
    unmount(): void;
    asFragment(): DocumentFragment;
    debug(...args: unknown[]): void;
  }
  interface RenderOptions { queries?: object; [option: string]: unknown }
  export type RenderResult = RenderControls & BoundQueries;
  export function render(ui: unknown, options?: RenderOptions & {queries?: undefined}): RenderResult;
  export function render(ui: unknown, options: RenderOptions): RenderControls;
  export function cleanup(): void;
  export function act(callback: () => void | Promise<void>): PromiseLike<void>;
  interface HookResult<T, P> {
    readonly result: {readonly current: T};
    rerender(props?: P): void;
    unmount(): void;
  }
  export function renderHook<T, P>(callback: (props: P) => T, options?: {initialProps?: P}): HookResult<T, P>;
`;

const testingLibraryUser = `
  interface UserSession {
    click(element: Element): Promise<void>;
    dblClick(element: Element): Promise<void>;
    tripleClick(element: Element): Promise<void>;
    hover(element: Element): Promise<void>;
    unhover(element: Element): Promise<void>;
    tab(options?: unknown): Promise<void>;
    keyboard(text: string): Promise<void>;
    pointer(input: unknown): Promise<void>;
    clear(element: Element): Promise<void>;
    type(element: Element, text: string, options?: unknown): Promise<void>;
    selectOptions(element: Element, values: string | Element | Array<string | Element>): Promise<void>;
    deselectOptions(element: Element, values: string | Element | Array<string | Element>): Promise<void>;
    upload(element: Element, files: File | File[]): Promise<void>;
  }
  export const userEvent: UserSession & {setup(options?: unknown): UserSession};
  export default userEvent;
`;

// The documented promise APIs of node-postgres. Connection configuration,
// unknown result columns and undocumented members remain opaque.
export const packageTypeContracts: ReadonlyMap<string, {readonly packageName: string; readonly text: string}> = new Map([
  ["next-intl", { packageName: "next-intl", text: translator + "\nexport function useTranslations(namespace?: string): Translator;" }],
  ["next-intl/server", { packageName: "next-intl", text: translator +
    "\nexport function getTranslations(namespace?: string | {locale?: string; namespace?: string}): Promise<Translator>;" }],
  ["pg", { packageName: "pg", text: pg }],
  ["react", { packageName: "react", text: hooks }],
  ["react-hook-form", { packageName: "react-hook-form", text: reactHookForm }],
  ["next/headers", { packageName: "next", text: nextHeaders }],
  ["next/navigation", { packageName: "next", text: nextNavigation }],
  ["next/server", { packageName: "next", text: nextServer }],
  ["@testing-library/react", { packageName: "@testing-library/react", text: testingLibraryReact }],
  ["@testing-library/dom", { packageName: "@testing-library/dom", text: testingLibraryDom }],
  ["@testing-library/user-event", { packageName: "@testing-library/user-event", text: testingLibraryUser }],
  ["@playwright/test", { packageName: "@playwright/test", text: playwright }],
  ["playwright", { packageName: "playwright", text: playwrightRuntime }],
  ["@jest/globals", { packageName: "@jest/globals", text: jestContract }],
  ["vitest", { packageName: "vitest", text: mockContract + "\nexport const vi: MockApi;" }],
  ["decimal.js", { packageName: "decimal.js", text: decimal }],
  ["zod", { packageName: "zod", text: zod() }],
  ["@supabase/supabase-js", { packageName: "@supabase/supabase-js", text: postgrest + `
    export interface SupabaseClient<Database = unknown, Schema = unknown> extends Client {}
    export function createClient<Database = unknown, Schema = unknown>(
      url: string, key: string, options?: unknown
    ): SupabaseClient<Database, Schema>;
  ` }],
  ["@supabase/ssr", { packageName: "@supabase/ssr", text: postgrest + `
    export function createBrowserClient<Database = unknown, Schema = unknown>(
      url: string, key: string, options?: unknown
    ): Client;
    export function createServerClient<Database = unknown, Schema = unknown>(
      url: string, key: string, options: unknown
    ): Client;
  ` }]
]);

export const versionedZodContracts: ReadonlyMap<string, {readonly packageName: string; readonly text: string}> = new Map([
  ["zod/v3", { packageName: "zod", text: zod(3) }],
  ["zod/v4", { packageName: "zod", text: zod(4) }]
]);

export const nodeProcessMethods: ReadonlySet<string> = new Set([
  "abort", "chdir", "cwd", "emit", "exit", "getActiveResourcesInfo", "hrtime",
  "kill", "memoryUsage", "nextTick", "off", "on", "once", "removeListener", "uptime"
]);
