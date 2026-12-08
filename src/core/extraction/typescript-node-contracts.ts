// These declarations are analysis inputs for identified Node.js APIs.
export const nodeGlobals = `
declare var process: {
  argv: string[];
  execArgv: string[];
  readonly argv0: string;
  readonly execPath: string;
  readonly version: string;
  readonly versions: { readonly node: string; readonly [component: string]: string | undefined };
  env: Record<string, string | undefined>;
  cwd(): string;
  getActiveResourcesInfo(): string[];
};
declare var Buffer: import("node:buffer").BufferConstructor;
type Buffer = import("node:buffer").Buffer;
declare namespace NodeJS {
  interface Timeout {
    ref(): this;
    unref(): this;
    hasRef(): boolean;
    refresh(): this;
  }
}
declare function setInterval<T extends unknown[]>(callback: (...args: T) => void, delay?: number, ...args: T): NodeJS.Timeout;
declare function setTimeout<T extends unknown[]>(callback: (...args: T) => void, delay?: number, ...args: T): NodeJS.Timeout;
`;

const fileContent = `
interface BinaryFile {
  readonly length: number;
  toString(encoding?: TextEncoding, start?: number, end?: number): string;
  indexOf(value: string | number | BinaryFile, offset?: number, encoding?: TextEncoding): number;
  lastIndexOf(value: string | number | BinaryFile, offset?: number, encoding?: TextEncoding): number;
  includes(value: string | number | BinaryFile, offset?: number, encoding?: TextEncoding): boolean;
  slice(start?: number, end?: number): BinaryFile;
  subarray(start?: number, end?: number): BinaryFile;
}
type TextEncoding = "utf8" | "utf-8" | "utf16le" | "utf-16le" | "ucs2" | "ucs-2" |
  "latin1" | "binary" | "ascii" | "base64" | "base64url" | "hex";
type ContentForEncoding<E> =
  0 extends 1 & E ? string | BinaryFile :
  E extends string ? Lowercase<E> extends TextEncoding ? string : string | BinaryFile :
  E extends null | undefined ? BinaryFile : string | BinaryFile;
type FileContent<O> =
  0 extends 1 & O ? string | BinaryFile :
  O extends { readonly encoding: infer E } ? ContentForEncoding<E> : ContentForEncoding<O>;
`;

const filePromises = `
interface FileKind {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
  isBlockDevice(): boolean;
  isCharacterDevice(): boolean;
  isFIFO(): boolean;
  isSocket(): boolean;
}
interface DirectoryEntry extends FileKind {
  readonly name: string | BinaryFile;
}
interface OpenFile {
  stat(options?: unknown): Promise<FileKind>;
  close(): Promise<void>;
  sync(): Promise<void>;
  datasync(): Promise<void>;
  readFile<const O = undefined>(options?: O): Promise<FileContent<O>>;
  writeFile(data: unknown, options?: unknown): Promise<void>;
}
type DirectoryItem<O> =
  0 extends 1 & O ? unknown :
  O extends { readonly withFileTypes: true } ? DirectoryEntry :
  O extends "buffer" ? BinaryFile :
  O extends TextEncoding | null | undefined ? string : unknown;
interface FilePromises {
  open(path: unknown, flags?: unknown, mode?: unknown): Promise<OpenFile>;
  stat(path: unknown, options?: unknown): Promise<FileKind>;
  lstat(path: unknown, options?: unknown): Promise<FileKind>;
  readFile<const O = undefined>(path: unknown, options?: O): Promise<FileContent<O>>;
  readdir<const O = undefined>(path: unknown, options?: O): Promise<DirectoryItem<O>[]>;
}
`;

const fs = fileContent + filePromises + `
export type Stats = FileKind;
export type BigIntStats = FileKind;
export function statSync(path: unknown, options?: unknown): FileKind;
export function lstatSync(path: unknown, options?: unknown): FileKind;
export function fstatSync(fd: number, options?: unknown): FileKind;
export function readFileSync<const O = undefined>(path: unknown, options?: O): FileContent<O>;
type ReadCallback<T> = (error: Error | null, data: T) => void;
export function readFile(path: unknown, callback: ReadCallback<BinaryFile>): void;
export function readFile<const O>(path: unknown, options: O, callback: ReadCallback<FileContent<O>>): void;
export function readdirSync<const O = undefined>(path: unknown, options?: O): DirectoryItem<O>[];
export const promises: FilePromises;
declare const fs: {
  statSync: typeof statSync;
  lstatSync: typeof lstatSync;
  fstatSync: typeof fstatSync;
  readFileSync: typeof readFileSync;
  readFile: typeof readFile;
  readdirSync: typeof readdirSync;
  promises: typeof promises;
};
export default fs;
`;

const fsPromises = fileContent + filePromises + `
export type FileHandle = OpenFile;
export const open: FilePromises["open"];
export const stat: FilePromises["stat"];
export const lstat: FilePromises["lstat"];
export const readFile: FilePromises["readFile"];
export const readdir: FilePromises["readdir"];
declare const promises: FilePromises;
export default promises;
`;

const childProcess = fileContent + `
type Output<O> =
  0 extends 1 & O ? string | BinaryFile :
  O extends { readonly encoding: "buffer" } | null | undefined ? BinaryFile :
  O extends { readonly encoding: infer E } ? ContentForEncoding<E> : string | BinaryFile;
export function execSync<const O = undefined>(command: string, options?: O): Output<O>;
export function execFileSync<const O = undefined>(file: string, args?: readonly string[], options?: O): Output<O>;
export function execFileSync<const O extends object>(file: string, options: O): Output<O>;
interface ProcessOutput {
  on(event: "data", listener: (chunk: BinaryFile) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "end" | "close", listener: () => void): this;
}
interface ProcessInput {
  write(chunk: string | BinaryFile): boolean;
  end(chunk?: string | BinaryFile): this;
}
interface ProcessEvents {
  close: (code: number | null, signal: string | null) => void;
  exit: (code: number | null, signal: string | null) => void;
  error: (error: Error) => void;
  spawn: () => void;
}
export interface ChildProcess {
  readonly pid?: number;
  readonly stdin: ProcessInput | null;
  readonly stdout: ProcessOutput | null;
  readonly stderr: ProcessOutput | null;
  on<E extends keyof ProcessEvents>(event: E, listener: ProcessEvents[E]): this;
  once<E extends keyof ProcessEvents>(event: E, listener: ProcessEvents[E]): this;
  kill(signal?: string | number): boolean;
}
export interface ChildProcessWithoutNullStreams extends ChildProcess {
  readonly stdin: ProcessInput;
  readonly stdout: ProcessOutput;
  readonly stderr: ProcessOutput;
}
interface SpawnOptions {
  readonly stdio?: unknown;
  readonly [option: string]: unknown;
}
export function spawn(command: string): ChildProcessWithoutNullStreams;
export function spawn(command: string, args: readonly string[], options: { readonly stdio: "pipe" | readonly ["pipe", "pipe", "pipe"]; readonly [option: string]: unknown }): ChildProcessWithoutNullStreams;
export function spawn(command: string, args: readonly string[]): ChildProcessWithoutNullStreams;
export function spawn(command: string, args: readonly string[], options?: SpawnOptions): ChildProcess;
export function spawn(command: string, options: SpawnOptions): ChildProcess;
interface SpawnResult<T> {
  readonly stdout: T | null;
  readonly stderr: T | null;
  readonly status: number | null;
  readonly signal: string | null;
  readonly error?: Error;
}
export function spawnSync<const O = undefined>(command: string, args?: readonly string[], options?: O): SpawnResult<Output<O>>;
export function spawnSync<const O extends object>(command: string, options: O): SpawnResult<Output<O>>;
declare const childProcess: {
  execSync: typeof execSync;
  execFileSync: typeof execFileSync;
  spawn: typeof spawn;
  spawnSync: typeof spawnSync;
};
export default childProcess;
`;

const http = fileContent + `
export interface IncomingMessage {
  readonly method?: string;
  readonly url?: string;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  [Symbol.asyncIterator](): AsyncIterator<BinaryFile>;
  on(event: "data", listener: (chunk: BinaryFile) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "end" | "close", listener: () => void): this;
}
export interface ServerResponse {
  readonly headersSent: boolean;
  setHeader(name: string, value: string | number | readonly string[]): this;
  writeHead(status: number, headers?: object): this;
  write(chunk: string | BinaryFile): boolean;
  end(chunk?: string | BinaryFile): this;
  on(event: "finish" | "close", listener: () => void): this;
  on(event: "error", listener: (error: Error) => void): this;
}
export interface Server {
  listen(port: number, host?: string, callback?: () => void): this;
  listen(port: number, callback: () => void): this;
  close(callback?: (error?: Error) => void): this;
  closeAllConnections(): void;
  on(event: "close" | "listening", listener: () => void): this;
  on(event: "error", listener: (error: Error) => void): this;
}
type RequestListener = (request: IncomingMessage, response: ServerResponse) => void;
export function createServer(listener?: RequestListener): Server;
export function createServer(options: object, listener: RequestListener): Server;
export interface ClientRequest {
  setTimeout(milliseconds: number, callback?: () => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  end(chunk?: string | BinaryFile): this;
}
type ResponseListener = (response: IncomingMessage) => void;
export function request(options: string | URL | object, callback?: ResponseListener): ClientRequest;
export function request(url: string | URL, options: object, callback?: ResponseListener): ClientRequest;
export function get(options: string | URL | object, callback?: ResponseListener): ClientRequest;
export function get(url: string | URL, options: object, callback?: ResponseListener): ClientRequest;
declare const http: { createServer: typeof createServer; request: typeof request; get: typeof get };
export default http;
`;

const https = `
export type { ClientRequest, IncomingMessage } from "node:http";
export const request: typeof import("node:http").request;
export const get: typeof import("node:http").get;
declare const https: { request: typeof request; get: typeof get };
export default https;
`;

const ws = `
type RawData = import("node:buffer").Buffer | ArrayBuffer | Blob | import("node:buffer").Buffer[];
interface WebSocketEvents {
  open: () => void;
  close: (code: number, reason: import("node:buffer").Buffer) => void;
  error: (error: Error) => void;
  message: (data: RawData, isBinary: boolean) => void;
}
declare class WebSocket {
  constructor(address: string | URL, protocolsOrOptions?: string | readonly string[] | object, options?: object);
  static readonly CONNECTING: 0;
  static readonly OPEN: 1;
  static readonly CLOSING: 2;
  static readonly CLOSED: 3;
  readonly readyState: number;
  on<E extends keyof WebSocketEvents>(event: E, listener: WebSocketEvents[E]): this;
  once<E extends keyof WebSocketEvents>(event: E, listener: WebSocketEvents[E]): this;
  send(data: string | ArrayBuffer | ArrayBufferView, callback?: (error?: Error) => void): void;
  close(code?: number, reason?: string | Uint8Array): void;
  terminate(): void;
}
export { WebSocket, RawData };
export default WebSocket;
`;

const readline = `
export interface Interface {
  on(event: "line", listener: (line: string) => void): this;
  on(event: "close", listener: () => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  close(): void;
}
export function createInterface(options: { readonly input: object; readonly [option: string]: unknown }): Interface;
declare const readline: { createInterface: typeof createInterface };
export default readline;
`;

const path = `
export function resolve(...paths: string[]): string;
export function join(...paths: string[]): string;
export function normalize(path: string): string;
export function dirname(path: string): string;
export function basename(path: string, suffix?: string): string;
export function extname(path: string): string;
export function relative(from: string, to: string): string;
export function isAbsolute(path: string): boolean;
export const delimiter: string;
export const sep: string;
interface Path {
  resolve: typeof resolve;
  join: typeof join;
  normalize: typeof normalize;
  dirname: typeof dirname;
  basename: typeof basename;
  extname: typeof extname;
  relative: typeof relative;
  isAbsolute: typeof isAbsolute;
  delimiter: string;
  sep: string;
  posix: Path;
  win32: Path;
}
export const posix: Path;
export const win32: Path;
declare const path: Path;
export default path;
`;

const crypto = fileContent + `
interface Digest {
  update(data: unknown, inputEncoding?: TextEncoding): this;
  digest<const E = undefined>(encoding?: E): ContentForEncoding<E>;
}
export function createHash(algorithm: string, options?: unknown): Digest;
export function createHmac(algorithm: string, key: unknown, options?: unknown): Digest;
export function randomBytes(size: number, callback?: undefined): import("node:buffer").Buffer;
export function randomBytes(size: number, callback: (error: Error | null, buffer: import("node:buffer").Buffer) => void): void;
export function randomUUID(options?: { readonly disableEntropyCache?: boolean }): string;
declare const crypto: {createHash: typeof createHash; createHmac: typeof createHmac; randomBytes: typeof randomBytes; randomUUID: typeof randomUUID};
export default crypto;
`;

const buffer = fileContent + `
export interface Buffer extends BinaryFile {
  readonly [index: number]: number;
  readonly byteLength: number;
  readonly byteOffset: number;
  readonly buffer: ArrayBufferLike;
  equals(other: Uint8Array | Buffer): boolean;
  slice(start?: number, end?: number): Buffer;
  subarray(start?: number, end?: number): Buffer;
  readUInt8(offset?: number): number;
}
export interface BufferConstructor {
  (value: number | string | ArrayLike<number> | ArrayBufferLike, encodingOrOffset?: TextEncoding | number, length?: number): Buffer;
  new (value: number | string | ArrayLike<number> | ArrayBufferLike, encodingOrOffset?: TextEncoding | number, length?: number): Buffer;
  from(value: string, encoding?: TextEncoding): Buffer;
  from(value: ArrayBufferLike, byteOffset?: number, length?: number): Buffer;
  from(value: ArrayLike<number> | {type: "Buffer"; data: number[]}): Buffer;
  alloc(size: number, fill?: string | number | Buffer, encoding?: TextEncoding): Buffer;
  allocUnsafe(size: number): Buffer;
  concat(values: readonly (Uint8Array | Buffer)[], totalLength?: number): Buffer;
  byteLength(value: string | ArrayBufferLike | ArrayBufferView | Buffer, encoding?: TextEncoding): number;
  isBuffer(value: unknown): value is Buffer;
}
export const Buffer: BufferConstructor;
declare const buffer: { Buffer: BufferConstructor };
export default buffer;
`;

const dotenv = `
interface DotenvOptions {
  path?: string | URL | readonly (string | URL)[];
  encoding?: string;
  quiet?: boolean;
  debug?: boolean;
  override?: boolean;
  processEnv?: Record<string, string | undefined>;
}
export function config(options?: DotenvOptions): { parsed?: Record<string, string>; error?: Error };
export function parse(input: string | Uint8Array): Record<string, string>;
declare const dotenv: { config: typeof config; parse: typeof parse };
export default dotenv;
`;

const moduleLoader = `
interface Require {
  (specifier: "pg"): typeof import("pg");
  (specifier: "dotenv"): typeof import("dotenv");
  (specifier: "fs" | "node:fs"): typeof import("node:fs");
  (specifier: "fs/promises" | "node:fs/promises"): typeof import("node:fs/promises");
  (specifier: "buffer" | "node:buffer"): typeof import("node:buffer");
  (specifier: "node:sqlite"): typeof import("node:sqlite");
  (specifier: string): unknown;
}
export function createRequire(filename: string | URL): Require;
declare const moduleLoader: { createRequire: typeof createRequire };
export default moduleLoader;
`;

// Row contents depend on SQL, bindings and statement settings.
const sqlite = `
export interface StatementSync {
  get(...bindings: unknown[]): unknown;
  all(...bindings: unknown[]): unknown[];
  run(...bindings: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}
export class DatabaseSync {
  constructor(filename: string | Uint8Array | URL, options?: unknown);
  open(): void;
  close(): void;
  exec(sql: string): void;
  prepare(sql: string): StatementSync;
}
`;

export const nodeTypeContracts: ReadonlyMap<string, { readonly packageName: string; readonly text: string }> = new Map([
  ["node:sqlite", { packageName: "node:sqlite", text: sqlite }],
  ["fs", { packageName: "node:fs", text: fs }],
  ["node:fs", { packageName: "node:fs", text: fs }],
  ["fs/promises", { packageName: "node:fs/promises", text: fsPromises }],
  ["node:fs/promises", { packageName: "node:fs/promises", text: fsPromises }],
  ["child_process", { packageName: "node:child_process", text: childProcess }],
  ["node:child_process", { packageName: "node:child_process", text: childProcess }],
  ["http", { packageName: "node:http", text: http }],
  ["node:http", { packageName: "node:http", text: http }],
  ["https", { packageName: "node:https", text: https }],
  ["node:https", { packageName: "node:https", text: https }],
  ["ws", { packageName: "ws", text: ws }],
  ["readline", { packageName: "node:readline", text: readline }],
  ["node:readline", { packageName: "node:readline", text: readline }],
  ["path", { packageName: "node:path", text: path }],
  ["node:path", { packageName: "node:path", text: path }],
  ["crypto", { packageName: "node:crypto", text: crypto }],
  ["node:crypto", { packageName: "node:crypto", text: crypto }],
  ["buffer", { packageName: "node:buffer", text: buffer }],
  ["node:buffer", { packageName: "node:buffer", text: buffer }],
  ["module", { packageName: "node:module", text: moduleLoader }],
  ["node:module", { packageName: "node:module", text: moduleLoader }],
  ["dotenv", { packageName: "dotenv", text: dotenv }]
]);
