export interface ExtractorCacheEntry {
  readonly cacheKey: string;
  readonly payload: unknown;
}

export interface ExtractorCachePort {
  get(cacheKey: string): unknown | undefined;
  getMany(cacheKeys: readonly string[]): ReadonlyMap<string, unknown>;
  put(cacheKey: string, payload: unknown): void;
  putMany(entries: readonly ExtractorCacheEntry[]): void;
}
