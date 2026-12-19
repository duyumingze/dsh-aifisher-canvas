/**
 * 下载设置：路径可编辑 + 保存立即生效（v1.159.2）。
 *
 * 用户原话：「下载设置内的路径修改不了」。
 * 根因：这块原来是 vendor 的 mountMediaDownloadSettings，只有「选择文件夹」按钮，在 DSH 里
 * 永远 POST cancelled（host 没有原生文件夹选择框）；host 的 PATCH directory 却已经能用。
 * 现在设置页换成插件自己的面板：直接填绝对路径 → 保存 → host 立即用新目录。
 *
 * 回归分两段：
 *   A. host（真路由 + 临时 DSH_HOME）
 *      相对/空/文件路径都 422；带引号的绝对路径会去掉引号并保存；保存后真的下载到新目录；恢复默认。
 *   B. 真画布（jsdom 挂 lib/canvas/canvas-app.js）
 *      设置 → 项目与数据里的下载设置是可编辑输入框（不再是恒取消的「选择文件夹」）→
 *      相对路径报错 → 文件路径报错 → 填新绝对路径保存 → 面板 / 摘要 / host 三处一致 →
 *      下一次下载真的落到新目录 → 带引号的路径回车也能保存 → 每次询问开关 → 恢复默认。
 *
 * 用法：node scripts/test-canvas-download-settings.mjs   （需要先 build）
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, createCanvasDom, mountCanvasApp, seedResume, settle, startHost } from './lib/canvas-harness.mjs';

const lines = [];
let failures = 0;
const check = (name, condition, extra = '') => {
  if (!condition) failures += 1;
  lines.push(`${condition ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
};

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);
const PROJECT_ID = 'proj-download-settings';

const host = await startHost();
const rawApi = host.hostApi;
async function api(method, path, body) {
  const result = await rawApi(method, path, body);
  let parsed = null;
  try {
    parsed = JSON.parse(result.text);
  } catch {
    parsed = null;
  }
  return { status: result.status, body: parsed, text: result.text };
}
const dataDir = () => join(host.fakeHome, 'storages', 'dsh-aifisher-canvas');
const defaultDir = () => join(dataDir(), 'downloads');
const settingsFile = () => join(dataDir(), 'downloads.json');

async function getSettings() {
  return (await api('GET', '/media-download/settings')).body;
}

try {
  console.log('=== A. host：下载目录设置与校验 ===');

  {
    const settings = await getSettings();
    check(
      '默认下载设置在数据目录的 downloads 下',
      settings?.defaultDirectory === defaultDir() &&
        settings?.directory === defaultDir() &&
        settings?.customDirectory === false &&
        settings?.askEachTime === false,
      JSON.stringify(settings),
    );
    const cancelled = await api('POST', '/media-download/settings/directory');
    check(
      '没有原生选择器：POST directory 仍明确回 cancelled（旧语义没被破坏）',
      cancelled.status === 200 && cancelled.body?.status === 'cancelled',
      JSON.stringify(cancelled.body),
    );
  }

  {
    const relative = await api('PATCH', '/media-download/settings', { directory: 'relative\\downloads' });
    check(
      '相对路径 → 422 DOWNLOAD_DIRECTORY_INVALID（不再悄悄拼到 host 的 cwd）',
      relative.status === 422 && relative.body?.code === 'DOWNLOAD_DIRECTORY_INVALID',
      `${relative.status} ${relative.body?.code}`,
    );
    check('相对路径没有落盘', !existsSync(settingsFile()));

    const empty = await api('PATCH', '/media-download/settings', { directory: '   ' });
    check(
      '空路径 → 422 DOWNLOAD_DIRECTORY_INVALID',
      empty.status === 422 && empty.body?.code === 'DOWNLOAD_DIRECTORY_INVALID',
      `${empty.status} ${empty.body?.code}`,
    );

    const fileTarget = join(host.fakeHome, 'not-a-folder.txt');
    writeFileSync(fileTarget, 'not a folder');
    const pointedAtFile = await api('PATCH', '/media-download/settings', { directory: fileTarget });
    check(
      '指向已有文件 → 422 DOWNLOAD_DIRECTORY_NOT_DIRECTORY',
      pointedAtFile.status === 422 && pointedAtFile.body?.code === 'DOWNLOAD_DIRECTORY_NOT_DIRECTORY',
      `${pointedAtFile.status} ${pointedAtFile.body?.code}`,
    );
  }

  const sourceDir = join(dataDir(), 'media', 'dl-settings', 'images');
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, 'shot.png'), PNG);

  {
    const target = join(host.fakeHome, '接口下载 目录');
    const quoted = await api('PATCH', '/media-download/settings', { directory: `"${target}"` });
    check(
      'host 接受带成对引号的绝对路径并去掉引号',
      quoted.status === 200 &&
        quoted.body?.customDirectory === true &&
        quoted.body?.directory === target &&
        quoted.body?.directoryAvailable === true,
      JSON.stringify(quoted.body),
    );
    const disk = JSON.parse(readFileSync(settingsFile(), 'utf8'));
    check('downloads.json 落盘的 directory 是去掉引号的绝对路径', disk.directory === target, String(disk.directory));

    const saved = await api('POST', '/media-download/save', {
      sourceUrl: '/api/aifisher/canvas/media/dl-settings/images/shot.png',
      fileName: 'shot.png',
    });
    check(
      '改完目录后下一次下载真的写到新目录',
      saved.status === 200 && saved.body?.status === 'saved' && saved.body?.directory === target,
      JSON.stringify(saved.body),
    );
    check('新目录里的文件存在且字节一致', existsSync(join(target, 'shot.png')) && readFileSync(join(target, 'shot.png')).equals(PNG));

    const reset = await api('DELETE', '/media-download/settings/directory');
    check(
      '恢复默认：directory 回到默认目录、customDirectory=false',
      reset.status === 200 &&
        reset.body?.customDirectory === false &&
        reset.body?.directory === defaultDir(),
      JSON.stringify(reset.body),
    );
  }

  console.log('\n=== B. 画布设置页：可编辑路径的面板 ===');
  {
    const saved = await api('POST', '/workflows', {
      id: PROJECT_ID,
      revision: 0,
      title: '下载设置回归',
      nodes: [
        {
          id: 'n1',
          type: 'Image',
          x: 0,
          y: 0,
          prompt: '下载设置回归',
          resultUrl: `/api/aifisher/canvas/media/dl-settings/images/shot.png`,
        },
      ],
      groups: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    });
    check('预置项目写入成功', saved.status === 200, String(saved.status));

    const { window } = await createCanvasDom({ dispatch: host.dispatch });
    seedResume(window, PROJECT_ID);
    await mountCanvasApp(window);
    await settle(1500);

    const $ = (selector) => window.document.querySelector(selector);
    const $$ = (selector) => [...window.document.querySelectorAll(selector)];
    const click = (element) => {
      if (!element) return false;
      element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
      return true;
    };
    async function waitFor(probe, timeoutMs = 15000) {
      const end = Date.now() + timeoutMs;
      let last;
      while (Date.now() < end) {
        last = await probe();
        if (last) return last;
        await settle(100);
      }
      return last;
    }
    const setInputValue = (input, value) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    };
    const noticeText = () => String($('[data-fisherai-download-notice]')?.textContent ?? '');
    const shownPath = () => String($('[data-fisherai-download-directory]')?.textContent ?? '');
    const summaryPath = () => String($('[data-fisherai-settings-row="downloads"] .afs-path')?.textContent ?? '').trim();

    window.dispatchEvent(new window.CustomEvent('fisherai:open-settings'));
    const settingsPage = await waitFor(() => $('[data-fisherai-page="settings"]'));
    check('设置页打开了', Boolean(settingsPage));
    const dataTab = await waitFor(() => $('[data-fisherai-settings-nav="data"]'));
    click(dataTab);
    const panel = await waitFor(() => $('[data-fisherai-download-settings="panel"]'));
    check('「项目与数据」里挂上了新的下载设置面板', Boolean(panel));
    check('只挂了一份下载设置面板', $$('[data-fisherai-download-settings]').length === 1, String($$('[data-fisherai-download-settings]').length));
    check('标题存在且 aria-labelledby 指向它', panel?.getAttribute('aria-labelledby') === 'fisherai-download-settings-title' && Boolean($('#fisherai-download-settings-title')));

    const loaded = await waitFor(() => {
      const value = shownPath();
      return value && value !== '正在读取…' ? value : '';
    });
    check('当前下载目录显示的是 host 默认目录', loaded.toLowerCase() === defaultDir().toLowerCase(), loaded);
    check('默认目录也写出来了', ($('[data-fisherai-download-default]')?.textContent ?? '').toLowerCase() === defaultDir().toLowerCase());
    check('面板不再有恒取消的「选择文件夹」按钮', !String($('[data-fisherai-settings-host="downloads"]')?.textContent ?? '').includes('选择文件夹'));
    check('状态文案说明正在使用默认下载目录', /正在使用默认下载目录/.test(noticeText) === false && /正在使用默认下载目录/.test(String($('[data-fisherai-download-status]')?.textContent ?? '')), String($('[data-fisherai-download-status]')?.textContent ?? ''));

    const input = $('[data-fisherai-download-directory-input]');
    const saveButton = $('[data-fisherai-download-directory-save]');
    const resetButton = $('[data-fisherai-download-directory-reset]');
    check('有可编辑的路径输入框（可用、非只读）', Boolean(input) && input.disabled === false && input.readOnly === false && input.tagName === 'INPUT', `${input?.tagName} disabled=${input?.disabled} readonly=${input?.readOnly}`);
    check('输入框预填当前下载目录', String(input?.value ?? '').toLowerCase() === defaultDir().toLowerCase(), String(input?.value ?? ''));
    check('初始恢复默认按钮不可点', resetButton?.disabled === true, String(resetButton?.disabled));
    check('上方「导出目录」摘要初始也是默认目录', summaryPath().toLowerCase().includes(defaultDir().toLowerCase()), summaryPath());

    // ---- 相对路径：前端先拦，不发给 host ----
    setInputValue(input, 'relative\\downloads');
    await settle(80);
    click(saveButton);
    const relativeNotice = await waitFor(() => (/绝对路径/.test(noticeText()) ? noticeText() : ''));
    check('填相对路径点保存 → 明确报错「绝对路径」', /绝对路径/.test(relativeNotice), relativeNotice);
    check('相对路径被拦后 host 仍是默认目录', (await getSettings()).customDirectory === false);
    check('报错后草稿还留在输入框里（不丢用户输入）', input.value === 'relative\\downloads', input.value);

    // ---- 用已有文件当目录：host 拒绝，面板照实转话 ----
    const existingFile = join(host.fakeHome, 'not-a-folder.txt');
    setInputValue(input, existingFile);
    await settle(80);
    click(saveButton);
    const fileNotice = await waitFor(() => {
      const text = noticeText();
      return $('[data-fisherai-download-notice="error"]') && /文件/.test(text) ? text : '';
    });
    check('填已有文件的路径 → host 拒绝，面板显示原因', /文件/.test(fileNotice), fileNotice);
    check('被 host 拒绝后没有改成自定义目录', (await getSettings()).customDirectory === false);
    check('报错提示角色是 alert', $('[data-fisherai-download-notice]')?.getAttribute('role') === 'alert');

    // ---- 合法新目录：点保存 → 面板、摘要、host、磁盘一致 ----
    const target = join(host.fakeHome, '画布 下载目录');
    setInputValue(input, target);
    await settle(80);
    click(saveButton);
    const savedNotice = await waitFor(() => {
      const text = noticeText();
      return $('[data-fisherai-download-notice="ok"]') && shownPath() === target ? text : '';
    });
    check('填合法绝对路径点「保存路径」→ 面板提示已保存', /已保存/.test(savedNotice), savedNotice);
    check('当前下载目录读数换成新路径', shownPath() === target, shownPath());
    check('输入框回填 host 规范化后的路径', input.value === target, input.value);
    const afterSave = await getSettings();
    check('host 设置真的改了（customDirectory=true, directory=新路径）', afterSave.customDirectory === true && afterSave.directory === target, JSON.stringify(afterSave));
    check('downloads.json 已落盘新路径', JSON.parse(readFileSync(settingsFile(), 'utf8')).directory === target);
    check('面板根属性标出已是自定义目录', panel?.getAttribute('data-fisherai-download-custom') === 'true', String(panel?.getAttribute('data-fisherai-download-custom')));
    check('「恢复默认目录」现在可点了', resetButton?.disabled === false, String(resetButton?.disabled));

    const summaryUpdated = await waitFor(() => (summaryPath().includes(target) ? summaryPath() : ''));
    check('上方「导出目录」摘要立即跟到新路径（不用重开设置页）', summaryUpdated.includes(target), summaryUpdated);
    check('「导出目录」行出现「自定义」标签', String($('[data-fisherai-settings-row="downloads"] .afs-draft')?.textContent ?? '') === '自定义');

    const savedViaUi = await api('POST', '/media-download/save', {
      sourceUrl: '/api/aifisher/canvas/media/dl-settings/images/shot.png',
      fileName: 'from-ui-settings.png',
    });
    check(
      '在面板保存后，下一次下载真的落到新目录',
      savedViaUi.status === 200 && savedViaUi.body?.status === 'saved' && savedViaUi.body?.directory === target,
      JSON.stringify(savedViaUi.body),
    );
    check('新目录里确实有这次下载的文件', existsSync(join(target, 'from-ui-settings.png')));

    // ---- Windows「复制文件地址」带引号 + 回车保存 ----
    const quotedTarget = join(host.fakeHome, '带引号 的下载');
    setInputValue(input, `"${quotedTarget}"`);
    await settle(80);
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    const enterNotice = await waitFor(() => {
      const text = noticeText();
      return $('[data-fisherai-download-notice="ok"]') && shownPath() === quotedTarget ? text : '';
    });
    check('带引号的路径按回车也能保存（引号自动去掉）', shownPath() === quotedTarget && input.value === quotedTarget && /已保存/.test(enterNotice), `${shownPath()} / ${enterNotice}`);
    check('带引号路径保存后 host 也是去掉引号的绝对路径', (await getSettings()).directory === quotedTarget);

    // ---- 每次询问开关：仍能写 host，但文案照实说 DSH 没有系统保存框 ----
    const ask = $('[data-fisherai-download-ask-each-time]');
    check('有「每次下载时询问保存位置」开关', Boolean(ask));
    const askCopyText = String(ask?.parentElement?.textContent ?? '');
    check('开关说明如实写 DSH 没有系统保存对话框', /DSH 版没有系统保存对话框/.test(askCopyText), askCopyText);
    ask.click();
    const askOnNotice = await waitFor(async () => {
      const state = await getSettings();
      return state.askEachTime === true && $('[data-fisherai-download-notice="info"]') ? noticeText() : '';
    });
    check('开启开关 → host askEachTime=true，并提示下载时会要求关闭', /已开启/.test(askOnNotice) && /关闭这个开关/.test(askOnNotice), askOnNotice);
    ask.click();
    const askOffNotice = await waitFor(async () => {
      const state = await getSettings();
      return state.askEachTime === false && $('[data-fisherai-download-notice="ok"]') ? noticeText() : '';
    });
    check('关闭开关 → host askEachTime=false', /已关闭/.test(askOffNotice), askOffNotice);
    check('开关关闭后复选框回 false', ask.checked === false);

    // ---- 恢复默认 ----
    click(resetButton);
    const resetNotice = await waitFor(() => {
      const text = noticeText();
      return /恢复默认下载目录/.test(text) && shownPath().toLowerCase() === defaultDir().toLowerCase() ? text : '';
    });
    check('点「恢复默认目录」→ 面板回到默认路径并提示', /已恢复默认下载目录/.test(resetNotice), resetNotice);
    check('恢复默认后输入框也回填默认路径', input.value.toLowerCase() === defaultDir().toLowerCase(), input.value);
    const afterReset = await getSettings();
    check('host 也回到默认目录（customDirectory=false）', afterReset.customDirectory === false && afterReset.directory === defaultDir(), JSON.stringify(afterReset));
    check('恢复默认后按钮重新变为不可点', resetButton?.disabled === true, String(resetButton?.disabled));
    const summaryReset = await waitFor(() => (summaryPath().toLowerCase().includes(defaultDir().toLowerCase()) ? summaryPath() : ''));
    check('摘要也跟着回到默认目录', summaryReset.toLowerCase().includes(defaultDir().toLowerCase()), summaryReset);
    check('「自定义」标签消失', !$('[data-fisherai-settings-row="downloads"] .afs-draft'));
  }

  console.log('\n=== C. 产物 ===');
  {
    const bundle = readFileSync(join(ROOT, 'lib/canvas/canvas-app.js'), 'utf8');
    check('画布产物含新面板契约属性', bundle.includes('data-fisherai-download-directory-input') && bundle.includes('data-fisherai-download-directory-save'));
    check('画布产物含摘要刷新事件', bundle.includes('fisherai:download-settings-changed'));
    const hostBundle = readFileSync(join(ROOT, 'lib/index.js'), 'utf8');
    check('host 产物含新错误码', hostBundle.includes('DOWNLOAD_DIRECTORY_NOT_DIRECTORY'));
  }
} catch (error) {
  failures += 1;
  lines.push(`FAIL  未捕获异常：${error?.stack ?? error}`);
}

console.log(lines.join('\n'));
console.log(`\nSUMMARY ${failures === 0 ? 'PASS' : 'FAIL'}  ${lines.filter((line) => line.startsWith('PASS')).length}/${lines.length} 项通过`);
if (failures > 0) {
  console.log('\n失败项：');
  for (const line of lines) if (line.startsWith('FAIL')) console.log(line);
}
process.exit(failures === 0 ? 0 : 1);
