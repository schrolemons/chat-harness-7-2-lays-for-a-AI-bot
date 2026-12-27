import {existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 24 || (process.platform === 'win32' && major === 24 && minor < 20)) {
  throw Error('请先安装Node.js 24.20或更新版本。');
}
// Never replace an existing dependency tree or touch a live profile.
if (!existsSync('node_modules')) {
  if (!process.env.npm_execpath) throw Error('首次使用请运行npm run quickstart。');
  const result = spawnSync(process.execPath, [process.env.npm_execpath, 'ci', '--no-fund', '--no-audit'], {
    cwd: root, stdio: 'inherit', windowsHide: true
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
const {startConsoleFixture} = await import('./console-ui-fixture.mjs');
const preview = await startConsoleFixture();
const close = () => preview.close();
try {
  for (const path of ['/', '/console/app.js', '/console/app.css', '/console/theme-init.js']) {
    const response = await fetch(preview.url + path, {redirect:'error', signal: AbortSignal.timeout(10000)});
    const body = await response.text();
    if (!response.ok || !body.trim() || (path === '/' && !body.includes('/console/app.js'))) {
      throw Error('控制台资源不可用，请运行npm run build:console后重试。');
    }
  }
  console.log('离线演示通过自检。使用模拟数据，不连接QQ、DSH或模型。');
  if (process.argv.includes('--check')) await close();
  else {
    console.log('用浏览器打开 ' + preview.url + ' ，按Ctrl+C退出。正式接入请看README.md。');
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, close);
  }
} catch (error) {
  await close();
  throw error;
}
