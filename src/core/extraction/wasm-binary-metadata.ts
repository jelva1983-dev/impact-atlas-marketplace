const modulePrefix = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
const maxEntries = 16_384;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export interface WasmBinaryMetadata {
  readonly functions: ReadonlyMap<string, number>;
  readonly tables: ReadonlyMap<string, number>;
  readonly initialSlots: ReadonlyMap<number, ReadonlyMap<number, number>>;
  readonly requiredFunctionImports?: readonly { readonly module: string; readonly name: string }[];
}

class Cursor {
  offset = 0;

  constructor(readonly bytes: Buffer) {}

  byte(): number {
    if (this.offset >= this.bytes.length) throw new RangeError("Incomplete WebAssembly metadata");
    return this.bytes[this.offset++]!;
  }

  slice(length: number): Buffer {
    const end = this.offset + length;
    if (end > this.bytes.length) throw new RangeError("Incomplete WebAssembly section");
    const result = this.bytes.subarray(this.offset, end);
    this.offset = end;
    return result;
  }

  integer(signed = false): number {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = this.byte();
      value += (byte & 127) * 2 ** shift;
      if ((byte & 128) !== 0) continue;
      if (signed && (byte & 64) !== 0) value -= 2 ** (shift + 7);
      if (value > (signed ? 0x7fffffff : 0xffffffff) || value < -0x80000000) break;
      return value;
    }
    throw new RangeError("Invalid WebAssembly integer");
  }

  count(): number {
    const count = this.integer();
    if (count > maxEntries) throw new RangeError("WebAssembly metadata exceeds the entry bound");
    return count;
  }
}

function requiredFunctions(section: Cursor): WasmBinaryMetadata["requiredFunctionImports"] {
  const functions: { module: string; name: string }[] = [];
  for (let count = section.count(); count > 0; count--) {
    const module = utf8.decode(section.slice(section.integer()));
    const name = utf8.decode(section.slice(section.integer()));
    if (section.byte() !== 0) return undefined;
    section.integer(); // Function type index.
    functions.push({ module, name });
  }
  return functions;
}

export function readWasmBinaryMetadata(bytes: Buffer): WasmBinaryMetadata | undefined {
  if (!bytes.subarray(0, modulePrefix.length).equals(modulePrefix)) return undefined;
  const runtime = (globalThis as typeof globalThis & {
    readonly WebAssembly?: { validate(bytes: Uint8Array): boolean };
  }).WebAssembly;
  if (!runtime?.validate(bytes)) return undefined;
  const functions = new Map<string, number>();
  const tables = new Map<string, number>();
  const initialSlots = new Map<number, Map<number, number>>();
  let requiredFunctionImports: WasmBinaryMetadata["requiredFunctionImports"] = [];
  const result = (slots: WasmBinaryMetadata["initialSlots"]): WasmBinaryMetadata => ({
    functions, tables, initialSlots: slots,
    ...(requiredFunctionImports === undefined ? {} : { requiredFunctionImports })
  });
  const withoutKnownSlots = () => result(new Map());
  try {
    const file = new Cursor(bytes);
    file.offset = modulePrefix.length;
    while (file.offset < bytes.length) {
      const id = file.byte();
      const section = new Cursor(file.slice(file.integer()));
      if (id === 2) {
        requiredFunctionImports = requiredFunctions(section);
      } else if (id === 7) {
        for (let item = section.count(); item > 0; item--) {
          const name = utf8.decode(section.slice(section.integer()));
          const kind = section.byte();
          const index = section.integer();
          if (kind === 0) functions.set(name, index);
          if (kind === 1) tables.set(name, index);
        }
      } else if (id === 9) {
        let total = 0;
        for (let item = section.count(); item > 0; item--) {
          const flags = section.integer();
          // Explicit constant offsets and function indices or reference expressions.
          // A dynamic offset or unsupported expression invalidates the slot map.
          if (flags > 7) return withoutKnownSlots();
          const active = (flags & 1) === 0;
          const index = active && (flags & 2) !== 0 ? section.integer() : 0;
          let offset = 0;
          if (active) {
            if (section.byte() !== 0x41) return withoutKnownSlots();
            offset = section.integer(true);
            if (offset < 0 || section.byte() !== 0x0b) return withoutKnownSlots();
          }
          if ((flags & 3) !== 0) {
            const kind = section.byte();
            if ((flags & 4) === 0 ? kind !== 0 : kind !== 0x70 && kind !== 0x6f) {
              return withoutKnownSlots();
            }
          }
          const count = section.count();
          total += count;
          if (total > maxEntries) return withoutKnownSlots();
          const slots = initialSlots.get(index) ?? new Map<number, number>();
          for (let entry = 0; entry < count; entry++) {
            let target: number | undefined;
            if ((flags & 4) === 0) target = section.integer();
            else {
              const opcode = section.byte();
              if (opcode === 0xd2) target = section.integer();
              else if (opcode !== 0xd0 || ![0x70, 0x6f].includes(section.byte())) {
                return withoutKnownSlots();
              }
              if (section.byte() !== 0x0b) return withoutKnownSlots();
            }
            if (!active) continue;
            if (target === undefined) slots.delete(offset + entry);
            else slots.set(offset + entry, target);
          }
          if (active) initialSlots.set(index, slots);
        }
      }
    }
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) return undefined;
    throw error;
  }
  return result(initialSlots);
}
