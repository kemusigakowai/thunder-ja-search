import { POSTING_SHARD_SIZE } from '../../domain/limits';

export type PostingOffsets = Uint16Array | Uint32Array;
const WORDS = POSTING_SHARD_SIZE / 32;
// 同じ容量になる件数を境に、2バイトのオフセットからビット配列へ切り替える。
const DENSE_THRESHOLD = (WORDS * Uint32Array.BYTES_PER_ELEMENT) / Uint16Array.BYTES_PER_ELEMENT;
export const EMPTY_OFFSETS = new Uint16Array();

function maskFor(offset: number): number {
  return 1 << (offset & 31);
}

function addSparse(words: Uint32Array, offsets: Uint16Array): void {
  for (const offset of offsets) {
    const slot = offset >>> 5;
    words[slot] = (words[slot] ?? 0) | maskFor(offset);
  }
}

function packSparse(offsets: Uint16Array): PostingOffsets {
  if (offsets.length < DENSE_THRESHOLD) return offsets;
  const words = new Uint32Array(WORDS);
  addSparse(words, offsets);
  return words;
}

export function offsetsFromSorted(offsets: readonly number[]): PostingOffsets {
  return packSparse(Uint16Array.from(offsets));
}

export function validateOffsets(raw: unknown): PostingOffsets {
  if (raw instanceof Uint32Array && raw.length === WORDS) return raw;
  if (!(raw instanceof Uint16Array) || raw.length >= DENSE_THRESHOLD)
    throw new Error('posting_record_invalid');
  let previous = -1;
  for (const offset of raw) {
    if (offset <= previous || offset >= POSTING_SHARD_SIZE)
      throw new Error('posting_record_invalid');
    previous = offset;
  }
  return raw;
}

export function* offsetsInOrder(offsets: PostingOffsets): Generator<number> {
  if (offsets instanceof Uint16Array) {
    yield* offsets;
    return;
  }
  for (let slot = 0; slot < offsets.length; slot++) {
    let word = offsets[slot] ?? 0;
    while (word !== 0) {
      const bit = 31 - Math.clz32(word & -word);
      yield slot * 32 + bit;
      word = (word & (word - 1)) >>> 0;
    }
  }
}

export function emptyOffsets(offsets: PostingOffsets): boolean {
  return offsets instanceof Uint16Array
    ? offsets.length === 0
    : !offsets.some((word) => word !== 0);
}

function sparseIntersection(a: Uint16Array, b: Uint16Array): Uint16Array {
  const result: number[] = [];
  let j = 0;
  for (const offset of a) {
    while (j < b.length && (b[j] ?? Infinity) < offset) j++;
    if (b[j] === offset) result.push(offset);
    if (j >= b.length) break;
  }
  return Uint16Array.from(result);
}

function sparseUnion(a: Uint16Array, b: Uint16Array): PostingOffsets {
  const merged: number[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const left = a[i] ?? Infinity;
    const right = b[j] ?? Infinity;
    merged.push(Math.min(left, right));
    if (left <= right) i++;
    if (right <= left) j++;
  }
  return offsetsFromSorted(merged);
}

/** シャード内で計算中の集合。共有された入力は、最初に変更する時だけ複製する。 */
export class PostingAccumulator {
  private ownBitmap: Uint32Array | undefined;

  constructor(private offsets: PostingOffsets | null = null) {}

  /** The view is valid until the next operation on this accumulator. */
  get value(): PostingOffsets {
    return this.offsets ?? EMPTY_OFFSETS;
  }

  private writable(words: Uint32Array): Uint32Array {
    if (words !== this.ownBitmap) this.ownBitmap = words.slice();
    return this.ownBitmap;
  }

  intersect(other: PostingOffsets): void {
    const previous = this.offsets;
    if (previous === null || previous === other) {
      this.offsets = other;
      return;
    }
    if (previous instanceof Uint32Array && other instanceof Uint32Array) {
      const result = this.writable(previous);
      for (let i = 0; i < WORDS; i++) result[i] = (result[i] ?? 0) & (other[i] ?? 0);
      this.offsets = result;
    } else if (previous instanceof Uint16Array && other instanceof Uint16Array) {
      this.offsets = sparseIntersection(previous, other);
    } else {
      const sparse = previous instanceof Uint16Array ? previous : other;
      const dense = previous instanceof Uint32Array ? previous : other;
      this.offsets = sparse.filter(
        (offset) => ((dense[offset >>> 5] ?? 0) & maskFor(offset)) !== 0,
      );
    }
  }

  union(other: PostingOffsets): void {
    const previous = this.offsets;
    if (previous === other || other.length === 0) return;
    if (previous === null || previous.length === 0) {
      this.offsets = other;
      return;
    }
    if (previous instanceof Uint16Array && other instanceof Uint16Array) {
      this.offsets = sparseUnion(previous, other);
      if (this.offsets instanceof Uint32Array) this.ownBitmap = this.offsets;
      return;
    }
    if (previous instanceof Uint32Array) {
      const result = this.writable(previous);
      if (other instanceof Uint32Array) {
        for (let i = 0; i < WORDS; i++) result[i] = (result[i] ?? 0) | (other[i] ?? 0);
      } else addSparse(result, other);
      this.offsets = result;
    } else if (other instanceof Uint32Array) {
      const result = this.writable(other);
      addSparse(result, previous);
      this.offsets = result;
    }
  }
}

/** 変更された文書だけを反映する。削除で疎になったビット配列はオフセット列に戻す。 */
export function updateOffsets(
  previous: PostingOffsets,
  changes: ReadonlyMap<number, boolean>,
): PostingOffsets {
  if (previous instanceof Uint16Array) {
    const kept = previous.filter((offset) => changes.get(offset) !== false);
    const added = [...changes]
      .filter(([, add]) => add)
      .map(([n]) => n)
      .sort((a, b) => a - b);
    const result = new PostingAccumulator(kept);
    result.union(offsetsFromSorted(added));
    return result.value;
  }
  const words = previous.slice();
  let removed = false;
  for (const [offset, add] of changes) {
    const slot = offset >>> 5;
    const mask = maskFor(offset);
    const word = words[slot] ?? 0;
    words[slot] = add ? word | mask : word & ~mask;
    if (!add) removed = true;
  }
  if (!removed) return words;
  const sparse: number[] = [];
  for (const offset of offsetsInOrder(words)) {
    sparse.push(offset);
    if (sparse.length === DENSE_THRESHOLD) return words;
  }
  return Uint16Array.from(sparse);
}
