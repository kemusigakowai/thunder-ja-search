export const SEARCH_PAGE_SIZE = 50;
export const MAX_QUERY_LENGTH_UTF16 = 8192;
export const MAX_QUERY_TERM_COUNT = 64;
// 表記候補数と SQLite MATCH の1語あたりの OR 分岐数を揃え、検索側が扱えない候補を作らない。
export const MAX_VARIANT_EXPANSIONS = 8;
export const SEARCH_DEBOUNCE_MS = 200;
export const POSTING_SHARD_SIZE = 4096;
export const BODY_FETCH_CONCURRENCY = 2;
export const MAX_BODY_REVALIDATIONS_PER_RUN = 20;
export const SEARCH_CONTEXT_TTL_MS = 300_000;
