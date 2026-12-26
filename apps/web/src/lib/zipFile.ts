const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  return crc;
});
const makeCrc = (bytes: Uint8Array) =>
  (bytes.reduce((crc, byte) => crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8), 0xffffffff) ^
    0xffffffff) >>>
  0;

/** Numbers, each with its size in bytes, in the order a ZIP file has them. */
function makeRecord(fields: ReadonlyArray<readonly [value: number, size: 2 | 4]>) {
  const view = new DataView(new ArrayBuffer(fields.reduce((sum, [, size]) => sum + size, 0)));
  let offset = 0;
  for (const [value, size] of fields) {
    if (size === 2) view.setUint16(offset, value, true);
    else view.setUint32(offset, value, true);
    offset += size;
  }
  return new Uint8Array(view.buffer);
}

/** A ZIP file of small texts by path, uncompressed. */
export function makeZipFile(files: Readonly<Record<string, string>>) {
  const encoder = new TextEncoder();
  const entries: Array<Uint8Array<ArrayBuffer>> = [];
  const directory: Array<Uint8Array<ArrayBuffer>> = [];
  let offset = 0;
  let directorySize = 0;
  for (const [path, text] of Object.entries(files)) {
    const name = encoder.encode(path);
    const content = encoder.encode(text);
    // Version 2.0, names in UTF-8, stored as is, dated 1 January 1980, the first day there is.
    const description = [
      [20, 2],
      [0x0800, 2],
      [0, 2],
      [0, 2],
      [0x21, 2],
      [makeCrc(content), 4],
      [content.length, 4],
      [content.length, 4],
      [name.length, 2],
      [0, 2],
    ] as const;
    const header = makeRecord([[0x04034b50, 4], ...description]);
    const listing = makeRecord([
      [0x02014b50, 4],
      [20, 2],
      ...description,
      [0, 2],
      [0, 2],
      [0, 2],
      [0, 4],
      [offset, 4],
    ]);
    entries.push(header, name, content);
    directory.push(listing, name);
    offset += header.length + name.length + content.length;
    directorySize += listing.length + name.length;
  }
  const count = Object.keys(files).length;
  const end = makeRecord([
    [0x06054b50, 4],
    [0, 2],
    [0, 2],
    [count, 2],
    [count, 2],
    [directorySize, 4],
    [offset, 4],
    [0, 2],
  ]);
  return new Blob([...entries, ...directory, end], { type: "application/zip" });
}
