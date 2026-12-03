const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const AdmZip = require('adm-zip');
const { Manager, download, extractZip, fetchGitHubJSON } = require('../src/core.cjs');
const { readPeFileVersion, fileVersionFromVersionInfo } = require('../src/pe-version.cjs');

async function tempDir(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pclaeg-opt-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

// Builds VS_VERSIONINFO blocks the way resource compilers lay them out.
const pad4 = buffer => Buffer.concat([buffer, Buffer.alloc((4 - buffer.length % 4) % 4)]);
function versionBlock(key, value, type, children = []) {
  const head = pad4(Buffer.concat([Buffer.alloc(6), Buffer.from(key + '\0', 'utf16le')]));
  const body = Buffer.concat([head, pad4(value), ...children.map(pad4)]);
  body.writeUInt16LE(body.length, 0);
  body.writeUInt16LE(type === 1 ? value.length / 2 : value.length, 2);
  body.writeUInt16LE(type, 4);
  return body;
}
function versionInfo(fileVersion) {
  const fixed = Buffer.alloc(52); fixed.writeUInt32LE(0xfeef04bd, 0);
  const text = value => Buffer.from(value + '\0', 'utf16le');
  const strings = [['CompanyName', 'Aegisub Team'], ...(fileVersion ? [['FileVersion', fileVersion]] : []), ['ProductName', 'Aegisub']];
  const table = versionBlock('080404b0', Buffer.alloc(0), 1, strings.map(([k, v]) => versionBlock(k, text(v), 1)));
  return versionBlock('VS_VERSION_INFO', fixed, 0, [versionBlock('StringFileInfo', Buffer.alloc(0), 1, [table])]);
}
// A minimal PE32+ image whose only section holds an RT_VERSION resource.
function peImage(info) {
  const rva = 0x1000, raw = 0x200;
  const rsrc = Buffer.alloc(0x58 + info.length);
  const directory = (at, id, target) => { rsrc.writeUInt16LE(1, at + 14); rsrc.writeUInt32LE(id, at + 16); rsrc.writeUInt32LE(target >>> 0, at + 20); };
  directory(0x00, 16, 0x80000000 | 0x18);
  directory(0x18, 1, 0x80000000 | 0x30);
  directory(0x30, 0x804, 0x48);
  rsrc.writeUInt32LE(rva + 0x58, 0x48); rsrc.writeUInt32LE(info.length, 0x4c);
  info.copy(rsrc, 0x58);
  const image = Buffer.alloc(raw + rsrc.length);
  image.write('MZ', 0, 'latin1'); image.writeUInt32LE(0x40, 0x3c);
  image.write('PE\0\0', 0x40, 'latin1');
  image.writeUInt16LE(1, 0x40 + 6); image.writeUInt16LE(240, 0x40 + 20);
  const optional = 0x40 + 24; image.writeUInt16LE(0x20b, optional);
  image.writeUInt32LE(rva, optional + 112 + 16); image.writeUInt32LE(rsrc.length, optional + 112 + 20);
  const section = optional + 240; image.write('.rsrc', section, 'latin1');
  image.writeUInt32LE(rsrc.length, section + 8); image.writeUInt32LE(rva, section + 12);
  image.writeUInt32LE(rsrc.length, section + 16); image.writeUInt32LE(raw, section + 20);
  rsrc.copy(image, raw);
  return image;
}

test('executable versions are read from the PE version resource without PowerShell', async t => {
  const root = await tempDir(t);
  assert.equal(fileVersionFromVersionInfo(versionInfo('3.4.2')), '3.4.2');
  assert.equal(fileVersionFromVersionInfo(versionInfo(null)), null);
  const exe = path.join(root, 'aegisub.exe'); await fs.writeFile(exe, peImage(versionInfo(' 3.2.2 ')));
  assert.equal(await readPeFileVersion(exe), '3.2.2');
  await fs.writeFile(exe, 'MZ but not a PE image');
  await assert.rejects(readPeFileVersion(exe));
});

test('downloads report the SHA-256 of the written bytes, including after a server restarts the transfer', async t => {
  const root = await tempDir(t), body = Buffer.from('0123456789'.repeat(1000));
  let calls = 0;
  const fetcher = async (_url, { headers }) => {
    calls++;
    const start = Number(/bytes=(\d+)/.exec(headers.Range)[1]);
    // First reply is a short partial body; the retry ignores Range and resends everything.
    if (calls === 1) return { ok: true, status: 206, headers: new Headers({ 'content-range': `bytes 0-99/${body.length}`, 'content-length': '100' }), body: [body.subarray(0, 100)] };
    assert.equal(start, 100);
    return { ok: true, status: 200, headers: new Headers({ 'content-length': String(body.length) }), body: [body.subarray(0, 4000), body.subarray(4000)] };
  };
  const file = path.join(root, 'file.bin');
  const result = await download('https://example.test/file.bin', file, () => {}, 1024 ** 2, fetcher);
  assert.deepEqual(await fs.readFile(file), body);
  assert.equal(result.size, body.length);
  assert.equal(result.sha256, require('node:crypto').createHash('sha256').update(body).digest('hex'));
});

test('extraction rejects entries whose inflated size differs from the declared size', async t => {
  const root = await tempDir(t), zip = new AdmZip();
  zip.addFile('aegisub.exe', Buffer.alloc(4096, 1));
  const good = path.join(root, 'good.zip'); zip.writeZip(good);
  await extractZip(good, path.join(root, 'good'));
  assert.equal((await fs.stat(path.join(root, 'good', 'aegisub.exe'))).size, 4096);
  // Understate the uncompressed size in the central directory record.
  const bytes = await fs.readFile(good), central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  bytes.writeUInt32LE(16, central + 24);
  const lying = path.join(root, 'lying.zip'); await fs.writeFile(lying, bytes);
  await assert.rejects(extractZip(lying, path.join(root, 'lying')));
  await assert.rejects(fs.stat(path.join(root, 'lying', 'aegisub.exe')), { code: 'ENOENT' });
});

test('GitHub API reads revalidate with ETag and reuse the cached body on 304', async t => {
  const cache = new Map(), seen = [];
  const fetcher = async (_url, { headers }) => {
    seen.push(headers['If-None-Match'] || null);
    if (headers['If-None-Match'] === '"v1"') return { ok: false, status: 304, headers: new Headers() };
    return { ok: true, status: 200, headers: new Headers({ etag: '"v1"' }), json: async () => [{ tag_name: 'v1' }] };
  };
  const first = await fetchGitHubJSON(fetcher, 'https://api.github.com/x', cache);
  first.data[0].tag_name = 'mutated by caller';
  const second = await fetchGitHubJSON(fetcher, 'https://api.github.com/x', cache);
  assert.deepEqual(seen, [null, '"v1"']);
  assert.deepEqual(second.data, [{ tag_name: 'v1' }]);
  const failing = await fetchGitHubJSON(async () => ({ ok: false, status: 403, headers: new Headers() }), 'https://api.github.com/y', cache);
  assert.deepEqual(failing, { ok: false, status: 403 });
});

test('plugin metadata is cached across restarts and refreshed when a script changes', async t => {
  const root = await tempDir(t), original = path.join(root, 'original');
  await fs.mkdir(path.join(original, 'automation', 'autoload'), { recursive: true });
  await fs.writeFile(path.join(original, 'aegisub.exe'), 'fixture');
  await fs.writeFile(path.join(original, 'automation', 'autoload', 'a.lua'), 'script_name = "First"\nscript_version = "1.0"');
  const manager = new Manager(path.join(root, 'data')); await manager.init();
  await manager.importVersion(original, 'A'); await manager.scanPlugins();
  const cacheFile = path.join(manager.root, 'cache', 'plugin-scan.json');
  assert.equal(Object.values(JSON.parse(await fs.readFile(cacheFile, 'utf8')).files)[0].fields.script_name, 'First');
  const restarted = new Manager(manager.root); await restarted.init();
  const v = restarted.state.instances[0], script = path.join(path.dirname(restarted.appDir(v)), 'automation', 'autoload', 'a.lua');
  assert.equal(v.plugins[0].name, 'First');
  await fs.writeFile(script, 'script_name = "Second, longer name"\nscript_version = "2.0"');
  await restarted.scanPlugins();
  assert.equal(restarted.state.instances[0].plugins[0].name, 'Second, longer name');
  assert.equal(restarted.state.instances[0].plugins[0].version, '2.0');
  await fs.rm(script); await restarted.scanPlugins();
  assert.deepEqual(JSON.parse(await fs.readFile(cacheFile, 'utf8')).files, {});
});

test('removing a version keeps it listed when its folder cannot be moved, and clears leftover trash on start', async t => {
  const root = await tempDir(t), original = path.join(root, 'original');
  await fs.mkdir(original); await fs.writeFile(path.join(original, 'aegisub.exe'), 'fixture');
  const manager = new Manager(path.join(root, 'data')); await manager.init();
  await manager.importVersion(original, 'A'); const id = manager.state.selected, folder = manager.dir(manager.instance(id));
  const rename = fs.rename;
  fs.rename = async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  try { await assert.rejects(manager.remove(id), /正被其他程序使用/); }
  finally { fs.rename = rename; }
  assert.equal(manager.state.instances.length, 1);
  await fs.access(path.join(folder, 'aegisub.exe'));
  await fs.mkdir(path.join(manager.root, 'trash', 'left-over'), { recursive: true });
  const restarted = new Manager(manager.root); await restarted.init();
  await assert.rejects(fs.access(path.join(manager.root, 'trash')), { code: 'ENOENT' });
});
