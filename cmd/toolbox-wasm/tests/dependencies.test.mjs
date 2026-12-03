import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('浏览器 WASM 可解析 XLSX 导出依赖', () => {
  const result = spawnSync('go', ['list', '-deps', './cmd/toolbox-wasm'], {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)),
    env: { ...process.env, CGO_ENABLED: '0', GOOS: 'js', GOARCH: 'wasm' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^github\.com\/xuri\/excelize(?:\/|$)/m);
});
