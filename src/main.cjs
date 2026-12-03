const { app, BrowserWindow, ipcMain, dialog, shell, net, nativeTheme, Tray, Menu } = require('electron');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Manager } = require('./core.cjs');
const { resolveStorage, configureStorage, migrateLibrary, relocateLibrary } = require('./storage.cjs');
const { registerAssociation } = require('./platform.cjs');
const { Updater } = require('./updater.cjs');
const { readAssociationStatus, openDefaultSettings, subtitleArguments, SubtitleQueue } = require('./ass-integration.cjs');
const { BackgroundController } = require('./background.cjs');
let win, manager, updater, pendingImport, background;
const subtitles = new SubtitleQueue(error => dialog.showErrorBox('字幕打开失败', error.message));
subtitles.enqueue(subtitleArguments(process.argv));
const associationExecutable = () => process.env.PORTABLE_EXECUTABLE_FILE || app.getPath('exe');
const associationPrefix = () => app.isPackaged ? [] : [path.join(__dirname, '..')];
const legacyRoots = ['aegisub-launcher', 'Aegisub Launcher', 'Electron'].map(name => path.join(app.getPath('appData'), name, 'library'));
let storage;
try {
  storage = resolveStorage({ packaged: app.isPackaged, executable: app.getPath('exe'), portableDir: process.env.PORTABLE_EXECUTABLE_DIR, testRoot: process.env.PCLAEG_TEST_ROOT, projectRoot: path.join(__dirname, '..') });
  configureStorage(app, storage.root);
} catch (e) {
  dialog.showErrorBox('存储位置不可用', `无法在启动器目录创建数据，请将启动器放到可写目录。\n${e.message}`);
  app.exit(1);
}
const gotLock = app.requestSingleInstanceLock();
app.setName('aegisub-launcher');
if (!gotLock) app.quit();
else {
  app.on('second-instance', (_event, argv, workingDirectory) => { if (background) background.show(); else if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } subtitles.enqueue(subtitleArguments(argv, workingDirectory)); });
  app.whenReady().then(async () => {
    const dataRoot = storage.root;
    try { if (!process.env.PCLAEG_TEST_ROOT) await migrateLibrary(dataRoot, legacyRoots); }
    catch (e) { dialog.showErrorBox('旧数据迁移失败', e.message); app.quit(); return; }
    manager = new Manager(dataRoot, event => { if (win && !win.isDestroyed()) win.webContents.send('progress', event); }, net.fetch.bind(net));
    updater = new Updater({ current: app.getVersion(), root: dataRoot, launcherDir: storage.launcherDir, fetcher: net.fetch.bind(net), progress: manager.progress });
    manager.chooseExecutable = async candidates => {
      const result = await dialog.showMessageBox(win, { type: 'question', noLink: true, buttons: ['取消', ...candidates.map(c => `${path.basename(c.path)} · ${c.version || '版本未知'}`)], defaultId: 0, cancelId: 0, message: '发现多个 Aegisub 程序，请选择要启动的版本', detail: candidates.map(c => `${c.relative}  →  ${c.version || '版本未知'}`).join('\n') });
      return result.response === 0 ? null : candidates[result.response - 1]?.path;
    };
    manager.browseExecutable = async (root, { sameDirectory }) => {
      manager.progress({ label: '等待选择 Aegisub 主程序…', percent: null });
      const result = await chooseFiles({
        title: sameDirectory ? '未自动识别到 Aegisub，请选择当前主程序所在目录内的 EXE 文件' : '未自动识别到 Aegisub，请选择此实例目录内的主程序。取消将撤销本次安装。',
        defaultPath: root, properties: ['openFile'], filters: [{ name: '可执行文件', extensions: ['exe'] }]
      });
      return result.canceled ? null : result.filePaths[0];
    };
    try { await manager.init(); } catch (e) { dialog.showErrorBox('数据读取失败', e.message); app.quit(); return; }
    nativeTheme.themeSource = manager.state.preferences.theme;
    win = new BrowserWindow({ width: 1240, height: 820, minWidth: 1000, minHeight: 680, icon: path.join(__dirname, 'assets', 'icon.png'), backgroundColor: '#f3f6fa', title: 'Aegisub Launcher', autoHideMenuBar: true, webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
    background = new BackgroundController({ app, win, Tray, Menu, icon: path.join(__dirname, 'assets', 'icon.ico'), getBehavior: () => manager.state.preferences.closeBehavior });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', e => e.preventDefault());
    await win.loadFile(path.join(__dirname, 'index.html'));
    await subtitles.start(manager);
    if (!process.env.PCLAEG_TEST_ROOT && manager.state.preferences.autoScan) manager.scanLocalVersions().catch(() => {});
  });
}
app.on('window-all-closed', () => app.quit());
async function chooseFiles(options) {
  try {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.focus();
      await win.webContents.executeJavaScript(`new Promise(resolve => {
        document.activeElement?.blur();
        document.documentElement.classList.add('native-picker');
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      })`);
    }
    return await dialog.showOpenDialog(win, options);
  } finally {
    if (win && !win.isDestroyed()) {
      await win.webContents.executeJavaScript("document.documentElement.classList.remove('native-picker')");
      win.focus();
      win.webContents.focus();
    }
  }
}
// Commands that only read state or open external views run without taking
// the manager's task lock; every other command is serialized through mutate().
const READ_ONLY_COMMANDS = new Set(['state', 'assStatus', 'updateCheck', 'cancel', 'cancelImport', 'releases', 'folder', 'external', 'scanLocal', 'dependencyGraph', 'syncPreview', 'dependencyPlan']);
const IMPORT_DIALOG = zip => ({ title: zip ? '导入 Aegisub 便携版 ZIP' : '选择完整的 Aegisub 目录（将复制到独立实例）', properties: [zip ? 'openFile' : 'openDirectory'], ...(zip ? { filters: [{ name: '便携版压缩包', extensions: ['zip'] }] } : {}) });
const commands = {
  async state(args) { return { ...manager.snapshot(), launcherVersion: app.getVersion(), updateSupported: app.isPackaged && process.platform === 'win32' && !process.env.PORTABLE_EXECUTABLE_FILE, updateResult: await updater.lastResult() }; },
  async updateCheck(args) { return updater.check(); },
  async updateInstall(args) {
    if (!app.isPackaged || process.platform !== 'win32' || process.env.PORTABLE_EXECUTABLE_FILE) throw new Error('一键更新仅支持 Windows 目录版，请下载 ZIP 并解压使用');
    if (manager.running.size) throw new Error('请先关闭由启动器启动的 Aegisub，再更新');
    const answer = await dialog.showMessageBox(win, { type: 'question', buttons: ['取消', '更新并重启'], defaultId: 0, cancelId: 0, message: '更新启动器并重启？', detail: '下载并校验官方稳定版，保留实例、配置、插件与数据目录设置。替换失败时恢复旧程序。' });
    if (answer.response !== 1) return null;
    const prepared = await updater.prepare(manager.abort?.signal);
    const { spawn } = require('node:child_process');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', prepared.worker, '-PlanFile', prepared.planFile], { detached: true, windowsHide: true, stdio: 'ignore', cwd: prepared.job });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref(); setTimeout(() => app.quit(), 800);
    return { restarting: true, version: prepared.version };
  },
  async cancel(args) { manager.abort?.abort(); return null; },
  async releases(args) { return manager.releases(args.source); },
  async install(args) { return manager.installRelease(args.source, args.tag, args.asset, args.name); },
  async chooseImport(args) {
    pendingImport = null;
    const result = await chooseFiles(IMPORT_DIALOG(args.zip));
    if (result.canceled) return null;
    pendingImport = { token: randomUUID(), file: result.filePaths[0] };
    return { token: pendingImport.token };
  },
  async cancelImport(args) { pendingImport = null; return null; },
  async import(args) {
    if (args.token) {
      if (pendingImport?.token !== args.token) throw new Error('文件选择已过期，请重新选择');
      const file = pendingImport.file; pendingImport = null;
      return manager.importVersion(file, args.name);
    }
    const result = await chooseFiles(IMPORT_DIALOG(args.zip));
    return result.canceled ? null : manager.importVersion(result.filePaths[0], args.name);
  },
  async select(args) { return manager.select(args.id); },
  async preference(args) { const result = await manager.setPreference(args.key, args.value); if (args.key === 'theme') nativeTheme.themeSource = args.value; return result; },
  async syncPreview(args) { return manager.previewSync(args); },
  async syncApply(args) { return manager.syncProfiles(args); },
  async profileCheck(args) { return manager.checkRestorePoints(); },
  async profileRestore(args) {
    const point = manager.state.restorePoints.find(p => p.id === args.pointId); if (!point) throw new Error('恢复点不存在');
    const result = await dialog.showMessageBox(win, { type: 'warning', buttons: ['取消', '回滚配置和插件'], defaultId: 0, cancelId: 0, message: `回滚“${point.label}”？`, detail: '恢复修改前的配置和插件。回滚前也会创建恢复点，不改变 Aegisub 程序或字幕文件。' });
    return result.response === 1 ? manager.restoreProfile(args.pointId) : null;
  },
  async dependencyGraph(args) { return manager.dependencyGraph(args.id); },
  async dependencyPlan(args) { return manager.planDependencies(args.id, null, !!args.replace); },
  async dependencyRepair(args) { return manager.repairDependencies(args.id, !!args.replace); },
  async dependencyResolve(args) { return manager.resolveModuleDuplicate(args.id, args.namespace, args.keepPath); },
  async scanLocal(args) { return manager.scanLocalVersions(); },
  async scanDirectory(args) { const result = await chooseFiles({ title: '选择要查找 Aegisub 的目录', properties: ['openDirectory'] }); return result.canceled ? null : manager.scanLocalVersions(result.filePaths); },
  async importDetected(args) { return manager.importLocalCandidate(args.token, args.name); },
  async releaseSourceAdd(args) { return manager.addReleaseSource(args.url); },
  async releaseSourceRemove(args) { return manager.removeReleaseSource(args.source); },
  async assStatus(args) { return readAssociationStatus(associationExecutable(), associationPrefix()); },
  async assRegister(args) {
    await registerAssociation(associationExecutable(), associationPrefix());
    await openDefaultSettings(url => shell.openExternal(url)); return { registered: true };
  },
  async assSettings(args) { await openDefaultSettings(url => shell.openExternal(url), !!args.general); return null; },
  async rename(args) { return manager.rename(args.id, args.name); },
  async clone(args) { return manager.clone(args.id, args.name); },
  async changeExecutable(args) { return manager.changeExecutable(args.id); },
  async launch(args) { return manager.launch(args.id); },
  async remove(args) {
    manager.ensureStopped(args.id);
    const v = manager.instance(args.id);
    const result = await dialog.showMessageBox(win, { type: 'warning', buttons: ['取消', '删除版本'], defaultId: 0, cancelId: 0, message: `彻底删除版本「${v.name}」？`, detail: '将删除此版本的全部程序、配置、插件、备份和自动保存文件，释放磁盘空间。此操作无法恢复。其他版本不受影响。' });
    if (result.response !== 1) return null;
    const defaultAssReset = manager.state.preferences.defaultAss === args.id;
    return { ...await manager.remove(args.id), defaultAssReset };
  },
  async pluginInstall(args) { return manager.addPlugin(args.id, args); },
  async pluginUpdate(args) { return manager.updatePlugin(args.id, args.pluginId); },
  async favoriteAdd(args) { return manager.addFavorite(args); },
  async favoriteRemove(args) { return manager.removeFavorite(args.favoriteId); },
  async favoriteInstall(args) { return manager.installFavorites(args.id, args.favoriteIds); },
  async pluginFeedAdd(args) { return manager.addPluginFeed(args.url, args.type || 'auto'); },
  async pluginFeedRemove(args) { return manager.removePluginFeed(args.url); },
  async pluginFeedDiscover(args) { return manager.discoverPluginFeeds(); },
  async pluginScan(args) { return manager.scanPlugins(args.id); },
  async changeStorage(args) {
    if (manager.running.size) throw new Error('请先关闭由启动器打开的 Aegisub，再迁移数据目录');
    const result = await chooseFiles({ title: '选择新的数据目录（迁移版本与插件，完成后重启）', defaultPath: manager.root, properties: ['openDirectory', 'createDirectory'] });
    if (result.canceled) return null;
    manager.progress({ label: '正在迁移版本与插件，旧目录将保留…', percent: null });
    const changed = await relocateLibrary(manager.root, result.filePaths[0], storage.configFile);
    if (changed) {
      subtitles.pause();
      setTimeout(() => { app.relaunch({ execPath: associationExecutable(), args: [...process.argv.slice(1).filter(arg => !/\.(ass|ssa)$/i.test(arg)), ...subtitles.pendingFiles()] }); app.quit(); }, 700);
    }
    return changed ? { relocated: true } : null;
  },
  async pluginImport(args) {
    const result = await chooseFiles({ title: '选择 Automation 脚本', properties: ['openFile'], filters: [{ name: 'Automation 脚本', extensions: ['lua', 'moon'] }] });
    return result.canceled ? null : manager.addPlugin(args.id, { file: result.filePaths[0], kind: args.kind });
  },
  async pluginToggle(args) { return manager.togglePlugin(args.id, args.pluginId); },
  async pluginRemove(args) {
    const result = await dialog.showMessageBox(win, { type: 'question', buttons: ['取消', '卸载插件'], defaultId: 0, cancelId: 0, message: '卸载这个插件？', detail: '仅删除当前实例内的该脚本。' });
    return result.response === 1 ? manager.removePlugin(args.id, args.pluginId) : null;
  },
  async folder(args) {
    let folder = args.kind === 'versions' ? path.join(manager.root, 'versions') : args.kind === 'cache' ? path.join(manager.root, 'cache') : manager.root;
    if (args.id) { const v = manager.instance(args.id); folder = args.plugins ? path.join(path.dirname(manager.appDir(v)), 'automation') : manager.dir(v); }
    const error = await shell.openPath(folder); if (error) throw new Error(error); return null;
  },
  async external(args) {
    const url = new URL(args.url); if (url.protocol !== 'https:') throw new Error('仅支持 HTTPS 页面');
    await shell.openExternal(url.href); return null;
  },
};
ipcMain.handle('command', async (event, command, args = {}) => {
  if (event.sender !== win?.webContents || event.senderFrame !== win.webContents.mainFrame) return { ok: false, error: '无效调用' };
  if (typeof command !== 'string' || !Object.hasOwn(commands, command)) return { ok: false, error: '未知操作' };
  try {
    const run = () => commands[command](args || {});
    return { ok: true, data: await (READ_ONLY_COMMANDS.has(command) ? run() : manager.mutate(run)) };
  } catch (e) { return e.code === 'EXECUTABLE_SELECTION_CANCELLED' ? { ok: true, data: null } : { ok: false, error: e.message }; }
});
