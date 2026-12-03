// OFD_TOOLBOX_WASM=/tmp/opencode/ofd-toolbox-report.wasm TEST_FONT=/path/to/chinese.ttf node --test cmd/toolbox-wasm/tests/report.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import vm from 'node:vm';

const web = fileURLToPath(new URL('../web/', import.meta.url));
const root = fileURLToPath(new URL('../../../', import.meta.url));

function unzip(buffer) {
  const end = buffer.length - 22;
  assert.equal(buffer.readUInt32LE(end), 0x06054b50);
  const entries = new Map();
  let offset = buffer.readUInt32LE(end + 16);
  for (let i = 0; i < buffer.readUInt16LE(end + 10); i++) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50);
    const method = buffer.readUInt16LE(offset + 10);
    const size = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const local = buffer.readUInt32LE(offset + 42);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const bytes = buffer.subarray(start, start + size);
    assert.ok(method === 0 || method === 8);
    entries.set(buffer.toString('utf8', offset + 46, offset + 46 + nameLength),
      method === 8 ? inflateRawSync(bytes) : bytes);
    offset += 46 + nameLength + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
  }
  return entries;
}

test('浏览器 Worker 校验和分析报告导出', { timeout: 180000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'toolbox-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const generated = spawnSync('go', ['run', './cmd/toolbox-wasm/tests/fixtures.go', dir],
    { cwd: root, encoding: 'utf8' });
  assert.equal(generated.status, 0, generated.stderr);
  const messages = [];
  let id = 1;
  let cancelOnProgress = false;
  const env = {
    console, WebAssembly, crypto: webcrypto, performance, TextEncoder, TextDecoder,
    Blob, setTimeout, clearTimeout, addEventListener() {},
    postMessage(message) {
      messages.push(message);
      if (cancelOnProgress && message.type === 'progress') {
        cancelOnProgress = false;
        env.onmessage({ data: { id: id++, command: 'cancel' } });
      }
    },
    async fetch() { return { ok: true, headers: new Map(), arrayBuffer: async () =>
      readFileSync(process.env.OFD_TOOLBOX_WASM || join(web, 'toolbox.wasm')) }; },
    importScripts(path) { vm.runInContext(readFileSync(join(web, path), 'utf8'), context); },
  };
  env.self = env;
  const context = vm.createContext(env);
  vm.runInContext(readFileSync(join(web, 'worker.js'), 'utf8'), context);
  async function waitFor(predicate) {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const index = messages.findIndex(predicate);
      if (index >= 0) return messages.splice(index, 1)[0];
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Worker 响应超时');
  }
  const ready = await waitFor((message) => ['ready', 'bootError'].includes(message.type));
  assert.equal(ready.type, 'ready', ready.error);
  async function send(command, payload, args) {
    const request = id++;
    env.onmessage({ data: { id: request, command, payload, args } });
    return waitFor((message) => message.id === request && (message.type === 'done' || message.error || 'result' in message));
  }
  async function call(command, ...args) {
    const message = await send(command, undefined, args);
    assert.equal(message.error || message.result?.error, undefined);
    return message.result;
  }
  function bytes(data) {
    env.inputBytes = data;
    return vm.runInContext('new Uint8Array(inputBytes)', context);
  }
  const doc = await call('openDocument', bytes(readFileSync(join(dir, 'base.ofd'))), '报告样本.ofd');
  const reports = {
    validate: await call('validateDocument', doc.id, vm.runInContext('({checkXSD: false})', context)),
    analyze: await call('analyzeDocument', doc.id),
  };
  const mounted = [];
  const originalMount = env.toolboxCompareFS.mountFont;
  env.toolboxCompareFS.mountFont = (...args) => {
    const mount = originalMount(...args);
    mounted.push(...mount.paths);
    return mount;
  };
  async function exported(kind, format, font = '') {
    const message = await send('reportExport', { kind, reportId: reports[kind].reportId, format, font });
    assert.equal(message.error, undefined, message.error);
    const result = message.result;
    assert.equal(result.name, `${kind === 'validate' ? 'validation' : 'analysis'}.${format}`);
    assert.equal(result.size, result.blob.size);
    assert.ok(result.size > 0);
    return { result, data: Buffer.from(await result.blob.arrayBuffer()) };
  }
  function assertCleanedUp() {
    for (const path of mounted) env.fs.stat(path, (error) => assert.equal(error?.code, 'ENOENT', path));
  }

  await t.test('没有字体时 OFD/PDF 返回提示；XLSX 无需字体且包含完整工作表', async () => {
    for (const kind of Object.keys(reports)) {
      for (const format of ['ofd', 'pdf']) {
        const message = await send('reportExport', { kind, reportId: reports[kind].reportId, format });
        assert.match(message.error, /中文字体/);
        assert.equal(message.result?.blob, undefined);
      }
      const { result, data } = await exported(kind, 'xlsx', '不存在的字体');
      assert.equal(result.mime, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      const files = unzip(data);
      assert.ok(files.has('[Content_Types].xml'));
      const workbook = files.get('xl/workbook.xml').toString();
      assert.match(workbook, /name="汇总"/);
      assert.match(workbook, kind === 'validate' ? /name="问题"/ : /name="页面"/);
      assert.match(files.get('xl/sharedStrings.xml').toString(), /报告样本\.ofd/);
      const json = await call(kind === 'validate' ? 'validateExport' : 'analyzeExport', reports[kind].reportId, 'json');
      assert.match(Buffer.from(json.data).toString(), /报告样本\.ofd/);
    }
  });

  await t.test('仅含西文的字体给出错误且释放临时挂载', async () => {
    const files = unzip(readFileSync(join(dir, 'base.ofd')));
    const font = [...files].find(([name]) => /\.(ttf|otf)$/i.test(name));
    assert.ok(font);
    await call('addFallbackFont', bytes(font[1]), '仅西文字体');
    for (const family of ['', '仅西文字体']) {
      const message = await send('reportExport', {
        kind: 'validate', reportId: reports.validate.reportId, format: 'ofd', font: family,
      });
      assert.match(message.error, /中文/);
      assertCleanedUp();
    }
  });

  await t.test('真实中文字体生成可重新打开的 OFD 和可搜索的 PDF',
    { skip: !process.env.TEST_FONT && '设置 TEST_FONT 以验证中文报告' }, async () => {
      await call('addFallbackFont', bytes(readFileSync(process.env.TEST_FONT)), '报告中文字体');
      for (const kind of Object.keys(reports)) {
        for (const format of ['ofd', 'pdf']) {
          const { result, data } = await exported(kind, format, format === 'pdf' ? '报告中文字体' : '');
          assert.equal(result.mime, format === 'ofd' ? 'application/ofd' : 'application/pdf');
          const title = kind === 'validate' ? 'OFD 校验报告' : 'OFD 分析报告';
          if (format === 'ofd') {
            const files = unzip(data);
            assert.ok(files.has('OFD.xml'));
            const content = [...files].filter(([name]) => name.endsWith('.xml')).map(([, data]) => data.toString()).join('\n');
            assert.ok(content.includes(title));
            assert.ok(content.includes('报告样本.ofd'));
            const reopened = await call('openDocument', bytes(data), result.name);
            assert.ok(reopened.pageCount > 0);
            assert.ok(reopened.fonts.some((font) => font.embedded));
            await call('closeDocument', reopened.id);
          } else {
            assert.match(data.toString('ascii', 0, 8), /^%PDF-/);
            assert.match(data.toString('ascii', -32), /%%EOF/);
            const path = join(dir, result.name);
            writeFileSync(path, data);
            const text = spawnSync('pdftotext', ['-layout', path, '-'], { encoding: 'utf8' });
            if (!text.error || text.error.code !== 'ENOENT') {
              assert.equal(text.status, 0, text.stderr);
              assert.ok(text.stdout.includes(title), text.stdout);
              assert.ok(text.stdout.includes('报告样本.ofd'), text.stdout);
            }
          }
          assertCleanedUp();
        }
      }
      cancelOnProgress = true;
      const cancelled = await send('reportExport', {
        kind: 'validate', reportId: reports.validate.reportId, format: 'pdf', font: '报告中文字体',
      });
      assert.equal(cancelled.code, 'cancelled');
      assertCleanedUp();
      await call('removeFallbackFont', '报告中文字体');
      const error = await send('reportExport', { kind: 'validate', reportId: reports.validate.reportId, format: 'pdf', font: '报告中文字体' });
      assert.match(error.error, /未注册/);
    });

  await t.test('错误参数、取消和重复导出不丢失缓存报告', async () => {
    for (const options of [{ kind: 'invalid' }, { reportId: 99999 }, { format: 'unknown' }]) {
      const message = await send('reportExport', { kind: 'validate', reportId: reports.validate.reportId, format: 'xlsx', ...options });
      assert.ok(message.error);
    }
    cancelOnProgress = true;
    const cancelled = await send('reportExport', { kind: 'analyze', reportId: reports.analyze.reportId, format: 'xlsx' });
    assert.equal(cancelled.code, 'cancelled');
    await exported('analyze', 'xlsx');
    assertCleanedUp();
    const stats = await call('memoryStats');
    assert.equal(stats.activeJobs, 0);
  });
});
