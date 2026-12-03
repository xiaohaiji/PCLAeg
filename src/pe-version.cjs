// Reads the FileVersion string from a Windows PE file's VERSIONINFO resource
// without spawning PowerShell. Returns null when the file has no version
// string; throws when the file is not a readable PE image so callers can fall
// back to the system API.
const fs = require('node:fs/promises');

const RT_VERSION = 16;
const MAX_RESOURCE_BYTES = 64 * 1024 ** 2;

async function readAt(handle, position, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

function utf16z(buffer, start, end) {
  let stop = start;
  while (stop + 1 < end && buffer.readUInt16LE(stop) !== 0) stop += 2;
  return { text: buffer.toString('utf16le', start, stop), next: stop + 2 };
}

const align4 = n => (n + 3) & ~3;

// Parses one VS_VERSIONINFO-style block (VS_VERSIONINFO, StringFileInfo,
// StringTable or String). Children are parsed lazily by the caller.
function block(buffer, offset, limit) {
  if (offset + 6 > limit) return null;
  const length = buffer.readUInt16LE(offset);
  if (length < 6) return null;
  const end = Math.min(offset + length, limit);
  const valueLength = buffer.readUInt16LE(offset + 2);
  const type = buffer.readUInt16LE(offset + 4);
  const { text: key, next } = utf16z(buffer, offset + 6, end);
  const valueStart = align4(next);
  const valueBytes = type === 1 ? valueLength * 2 : valueLength;
  return { key, end, valueStart, valueEnd: Math.min(valueStart + valueBytes, end), childStart: align4(valueStart + valueBytes) };
}

function* children(buffer, parent) {
  let cursor = parent.childStart;
  while (cursor + 6 <= parent.end) {
    const child = block(buffer, cursor, parent.end);
    if (!child) return;
    yield child;
    cursor = align4(child.end);
  }
}

function fileVersionFromVersionInfo(buffer) {
  const root = block(buffer, 0, buffer.length);
  if (!root || root.key !== 'VS_VERSION_INFO') throw new Error('VERSIONINFO 资源无效');
  for (const info of children(buffer, root)) {
    if (info.key !== 'StringFileInfo') continue;
    for (const table of children(buffer, info)) {
      for (const entry of children(buffer, table)) {
        // Read up to the terminating NUL instead of trusting wValueLength, which
        // some resource compilers record in bytes instead of characters.
        if (entry.key === 'FileVersion') return utf16z(buffer, entry.valueStart, entry.end).text.trim() || null;
      }
    }
  }
  return null;
}

async function readPeFileVersion(file) {
  const handle = await fs.open(file, 'r');
  try {
    const dos = await readAt(handle, 0, 64);
    if (dos.length < 64 || dos.toString('latin1', 0, 2) !== 'MZ') throw new Error('不是 PE 文件');
    const peOffset = dos.readUInt32LE(0x3c);
    const header = await readAt(handle, peOffset, 24 + 240);
    if (header.length < 24 || header.toString('latin1', 0, 4) !== 'PE\0\0') throw new Error('不是 PE 文件');
    const sectionCount = header.readUInt16LE(6), optionalSize = header.readUInt16LE(20);
    const optional = await readAt(handle, peOffset + 24, optionalSize);
    const magic = optional.readUInt16LE(0);
    const directories = magic === 0x20b ? 112 : magic === 0x10b ? 96 : -1;
    if (directories < 0 || optional.length < directories + 24) throw new Error('PE 可选头无效');
    const resourceRva = optional.readUInt32LE(directories + 16), resourceSize = optional.readUInt32LE(directories + 20);
    if (!resourceRva || !resourceSize) return null;
    const sections = await readAt(handle, peOffset + 24 + optionalSize, sectionCount * 40);
    let section;
    for (let i = 0; i + 40 <= sections.length; i += 40) {
      const virtualAddress = sections.readUInt32LE(i + 12), virtualSize = Math.max(sections.readUInt32LE(i + 8), sections.readUInt32LE(i + 16));
      if (resourceRva >= virtualAddress && resourceRva < virtualAddress + virtualSize) {
        section = { virtualAddress, rawSize: sections.readUInt32LE(i + 16), rawOffset: sections.readUInt32LE(i + 20) };
        break;
      }
    }
    if (!section) throw new Error('找不到资源节');
    const base = section.rawOffset + (resourceRva - section.virtualAddress);
    const length = Math.min(section.rawSize - (resourceRva - section.virtualAddress), MAX_RESOURCE_BYTES);
    const rsrc = await readAt(handle, base, length);
    const entries = offset => {
      if (offset + 16 > rsrc.length) throw new Error('资源目录越界');
      const count = rsrc.readUInt16LE(offset + 12) + rsrc.readUInt16LE(offset + 14), list = [];
      for (let i = 0; i < count && offset + 16 + i * 8 + 8 <= rsrc.length; i++) {
        const at = offset + 16 + i * 8, name = rsrc.readUInt32LE(at), target = rsrc.readUInt32LE(at + 4);
        list.push({ id: name & 0x80000000 ? null : name, directory: !!(target & 0x80000000), offset: target & 0x7fffffff });
      }
      return list;
    };
    const type = entries(0).find(e => e.id === RT_VERSION && e.directory);
    if (!type) return null;
    const name = entries(type.offset).find(e => e.directory);
    if (!name) return null;
    const language = entries(name.offset).find(e => !e.directory);
    if (!language || language.offset + 8 > rsrc.length) return null;
    const dataRva = rsrc.readUInt32LE(language.offset), dataSize = rsrc.readUInt32LE(language.offset + 4);
    const start = dataRva - resourceRva;
    if (start < 0 || start + dataSize > rsrc.length) throw new Error('版本资源越界');
    return fileVersionFromVersionInfo(rsrc.subarray(start, start + dataSize));
  } finally { await handle.close(); }
}

module.exports = { readPeFileVersion, fileVersionFromVersionInfo };
