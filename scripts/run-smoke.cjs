// Runs packaged-app smoke checks one after another and removes the
// .test-data folders each passing check created. Failed checks keep their
// data for inspection. Usage:
//   node scripts/run-smoke.cjs                 run the default CI set
//   node scripts/run-smoke.cjs tests/a.cjs ... run the given checks
//   node scripts/run-smoke.cjs --keep ...      keep data even after a pass
//   node scripts/run-smoke.cjs --clean         delete leftover per-run test folders
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, '.test-data');
const DEFAULT = [
  'restore-status-ui-smoke',
  'package-smoke',
  'source-management-ui-smoke',
  'executable-selection-ui-smoke',
  'ass-default-ui-smoke',
  'updater-ui-smoke',
  'readability-ui-smoke',
  'favorites-background-ui-smoke',
  'depctrl-diagnostics-ui-smoke'
].map(name => `tests/${name}.cjs`);
// Per-run folders end in a millisecond timestamp or a mkdtemp suffix; shared
// seed libraries such as network-library are kept.
const PER_RUN = /-(\d{13}|[A-Za-z0-9]{6})$/;

const list = () => { try { return fs.readdirSync(DATA); } catch { return []; } };
function remove(names) {
  for (const name of names) {
    try { fs.rmSync(path.join(DATA, name), { recursive: true, force: true, maxRetries: 3 }); }
    catch (error) { console.warn(`无法清理 .test-data/${name}：${error.message}`); }
  }
}

const args = process.argv.slice(2);
if (args.includes('--clean')) {
  const leftovers = list().filter(name => PER_RUN.test(name));
  remove(leftovers);
  console.log(`已清理 ${leftovers.length} 个测试目录`);
  process.exit(0);
}
const keep = args.includes('--keep');
const files = args.filter(arg => !arg.startsWith('--'));
for (const file of files.length ? files : DEFAULT) {
  const before = new Set(list());
  console.log(`\n▶ ${file}`);
  const { status, error } = spawnSync(process.execPath, [file], { cwd: ROOT, stdio: 'inherit' });
  if (error || status !== 0) {
    console.error(`✖ ${file} 失败，测试数据保留在 .test-data 中`);
    process.exit(status || 1);
  }
  if (!keep) remove(list().filter(name => !before.has(name)));
}
