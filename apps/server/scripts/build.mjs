import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workspaceRoot = resolve(serverRoot, '../..');
const webDist = resolve(workspaceRoot, 'apps/web/dist');
const publicDir = resolve(serverRoot, 'public');
const localRequire = createRequire(import.meta.url);
// 飞书 SDK 携带本地补丁（patches/@larksuiteoapi__node-sdk@*.patch：心跳活性守护、安全断连、WS 重连次数上限 + 指数退避）。
// pnpm patch 只在本 workspace 生效，全局安装的用户会拿到未打补丁的 SDK，因此补丁必须随包分发。
// 方案：把已打补丁的 SDK 单独打成 dist/vendor/lark-sdk.cjs（CJS 格式，axios/ws/qs 等依赖保持
// external，但将 SDK 自带的 protobufjs 一起内联，避免 SDK 顶层清空 protobufjs.util.Long 时污染
// 宿主 server 的 protobufjs v8 int64 编解码；并通过 CJS banner 把 @larksuiteoapi/node-sdk 的真实
// enclosing node_modules 追加到 module.paths，确保扁平 npm 与严格 pnpm workspace 下都无需 NODE_PATH
// 即可解析其余传递依赖），业务代码通过 src/lark/sdk.ts 加载它。
// 不能直接打进 ESM 主 bundle：SDK 产物混用 require 与顶层 await，会触发模块格式冲突。
const larkSdkPkgPath = localRequire.resolve('@larksuiteoapi/node-sdk/package.json');
const larkSdkPkg = JSON.parse(readFileSync(larkSdkPkgPath, 'utf8'));
const larkSdkEntry = join(dirname(larkSdkPkgPath), 'lib', 'index.js');
const larkSdkRequire = createRequire(larkSdkPkgPath);
const larkSdkExternals = Object.keys(larkSdkPkg.dependencies ?? {}).filter(dep => dep !== 'protobufjs');
const larkSdkBanner = [
  '"use strict";',
  '(() => {',
  '  if (typeof module === "undefined" || !Array.isArray(module.paths)) return;',
  '  try {',
  '    const fs = require("node:fs");',
  '    const path = require("node:path");',
  '    let resolvedPkg;',
  '    try {',
  '      resolvedPkg = require.resolve("@larksuiteoapi/node-sdk/package.json");',
  '    } catch {',
  '      resolvedPkg = require.resolve("@larksuiteoapi/node-sdk");',
  '    }',
  '    const candidates = [];',
  '    try {',
  '      candidates.push(fs.realpathSync(resolvedPkg));',
  '    } catch {}',
  '    if (!candidates.includes(resolvedPkg)) candidates.push(resolvedPkg);',
  '    for (const pkgPath of candidates) {',
  '      let dir = path.dirname(pkgPath);',
  '      while (true) {',
  '        if (path.basename(dir).toLowerCase() !== "node_modules") {',
  '          const nodeModulesDir = path.join(dir, "node_modules");',
  '          if (!module.paths.includes(nodeModulesDir) && fs.existsSync(nodeModulesDir)) {',
  '            module.paths.push(nodeModulesDir);',
  '          }',
  '        }',
  '        const parent = path.dirname(dir);',
  '        if (parent === dir) break;',
  '        dir = parent;',
  '      }',
  '    }',
  '  } catch {}',
  '})();'
].join('\n');
// claude-agent-acp 从 0.103 起只导出 "." 和 "./package.json"，不能再 deep import
// dist/*。构建入口统一从 package.json 的 bin 字段解析，避免依赖内部目录结构。
function packageBin(packageName, binName) {
  const packageJsonPath = localRequire.resolve(`${packageName}/package.json`);
  const { bin } = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  const relative = typeof bin === 'string' ? bin : bin?.[binName];
  if (!relative) throw new Error(`${packageName} 未声明 ${binName} 入口`);
  return resolve(dirname(packageJsonPath), relative);
}
const aliases = new Map([
  ['acpx/runtime', fileURLToPath(import.meta.resolve('acpx/runtime'))],
  ['@agent-dock/agent-dock-acp-client', 'packages/acp-client/src/index.ts'],
  ['@agent-dock/agent-dock-herder-client', 'packages/herder-client/src/index.ts'],
  ['@agent-dock/agent-dock-config', 'packages/config/src/index.ts'],
  ['@agent-dock/agent-dock-runtime', 'packages/agent-runtime/src/index.ts'],
  ['@agent-dock/agent-dock-shared/genui', 'packages/shared/src/genui/index.ts'],
  ['@agent-dock/agent-dock-shared', 'packages/shared/src/index.ts'],
  ['@agent-dock/agent-dock-storage', 'packages/storage/src/index.ts'],
  ['@agent-dock/agent-dock-transports', 'packages/transports/src/index.ts']
]);

rmSync(resolve(serverRoot, 'dist'), { recursive: true, force: true });
if (!existsSync(resolve(webDist, 'index.html'))) throw new Error('Web UI is not built. Run pnpm --dir apps/web build first.');
rmSync(publicDir, { recursive: true, force: true });
cpSync(webDist, publicDir, { recursive: true });
await build({
  entryPoints: [resolve(serverRoot, 'src/cli.ts')],
  outfile: resolve(serverRoot, 'dist/cli.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  packages: 'external',
  sourcemap: true,
  plugins: [{
    name: 'agent-dock-workspace',
    setup(buildApi) {
      buildApi.onResolve({ filter: /^(?:acpx\/runtime|@agent-dock\/agent-dock-)/ }, args => {
        const target = aliases.get(args.path);
        return target ? { path: isAbsolute(target) ? target : resolve(workspaceRoot, target) } : undefined;
      });
    }
  }]
});

// 单独把打补丁的飞书 SDK 打成 CJS vendor。除 protobufjs 外其余依赖（axios/ws/qs 等）保持 external：
// - protobufjs 必须内联 SDK 自己的依赖版本，防止 SDK 初始化清空 protobufjs.util.Long 污染宿主 protobufjs v8；
// - banner 在首条外部 require 前把 @larksuiteoapi/node-sdk 的 enclosing node_modules 追加到 module.paths，
//   兼容扁平 npm 安装与严格 pnpm 隔离布局（不依赖 hoisted NODE_PATH）。业务侧通过 src/lark/sdk.ts 加载。
const vendorDir = resolve(serverRoot, 'dist', 'vendor');
mkdirSync(vendorDir, { recursive: true });
const larkSdkOutfile = resolve(vendorDir, 'lark-sdk.cjs');
const larkSdkBuild = await build({
  entryPoints: [larkSdkEntry],
  outfile: larkSdkOutfile,
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  external: larkSdkExternals,
  metafile: true,
  banner: { js: larkSdkBanner }
});

// 构建期自检：确保产物确实内联了 @larksuiteoapi/node-sdk 自带的 protobufjs 且未把 protobufjs 留作 external，
// 并确保本地 pnpm patch 的关键修复逻辑已经打入产物（防止未打补丁的 SDK 静默混入发布包）。
const larkSdkOutputMeta = Object.values(larkSdkBuild.metafile.outputs)[0];
const leakedProtobufExternals = (larkSdkOutputMeta?.imports ?? [])
  .filter(item => item.external && /^(?:protobufjs(?:\/|$)|@protobufjs\/|long(?:\/|$))/.test(item.path))
  .map(item => item.path);
if (leakedProtobufExternals.length > 0) {
  throw new Error(`dist/vendor/lark-sdk.cjs must bundle @larksuiteoapi/node-sdk's protobufjs runtime, found external: ${leakedProtobufExternals.join(', ')}`);
}
const expectedLarkProtobufMinimal = realpathSync(larkSdkRequire.resolve('protobufjs/minimal'));
const bundledLarkInputs = new Set(
  Object.keys(larkSdkBuild.metafile.inputs).map(input => {
    const abs = resolve(process.cwd(), input);
    try { return realpathSync(abs); } catch { return abs; }
  })
);
if (!bundledLarkInputs.has(expectedLarkProtobufMinimal)) {
  throw new Error(`dist/vendor/lark-sdk.cjs did not bundle @larksuiteoapi/node-sdk's protobufjs runtime (${expectedLarkProtobufMinimal})`);
}
const bundledLarkSdkCode = readFileSync(larkSdkOutfile, 'utf8');
for (const requiredPatchMarker of ['applyReconnectOverrides', 'maxPingIntervalMs', 'cancelHandshake', 'livenessWsInstance']) {
  if (!bundledLarkSdkCode.includes(requiredPatchMarker)) {
    throw new Error(`dist/vendor/lark-sdk.cjs is missing expected @larksuiteoapi/node-sdk patch marker "${requiredPatchMarker}"`);
  }
}

// 内置 ACP 适配器（Claude / Codex）随包分发。两者及其纯 JS 依赖都能完整打进单个 ESM，
// 因此不必再把 @agentclientprotocol/* 以及它们携带的平台二进制（各数百 MB）作为
// 生产依赖安装。packages/acp-client/agents/*.mjs 优先加载相邻的 ../vendor 文件，
// 本地源码调试（未构建 dist）时才回退到 node_modules。
for (const [name, entry] of [
  ['claude-agent-acp', packageBin('@agentclientprotocol/claude-agent-acp', 'claude-agent-acp')],
  ['codex-acp', localRequire.resolve('@agentclientprotocol/codex-acp')]
]) {
  await build({
    entryPoints: [entry],
    outfile: resolve(vendorDir, `${name}.mjs`),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22'
  });
}
// 老 glibc 基线编译的原生兜底产物（见 packages/storage/src/native.ts）：由
// scripts/build-sqlite-prebuild.mjs 用 debian:10 容器生成并入库，构建时原样搬进 dist。
const nativeVendor = resolve(serverRoot, 'vendor/native');
if (existsSync(nativeVendor)) cpSync(nativeVendor, resolve(vendorDir, 'native'), { recursive: true });
const agentsDir = resolve(serverRoot, 'dist/agents');
mkdirSync(agentsDir, { recursive: true });
cpSync(resolve(workspaceRoot, 'packages/acp-client/agents/claude-acp.mjs'), resolve(agentsDir, 'claude-acp.mjs'));
cpSync(resolve(workspaceRoot, 'packages/acp-client/agents/codex-acp.mjs'), resolve(agentsDir, 'codex-acp.mjs'));
cpSync(resolve(workspaceRoot, 'packages/acp-client/agents/ssh-session-host.mjs'), resolve(agentsDir, 'ssh-session-host.mjs'));
const assetsDir = resolve(serverRoot, 'dist/assets');
mkdirSync(assetsDir, { recursive: true });
cpSync(resolve(serverRoot, 'src/lark/assets/agentdock-bouncing-ball.webp'), resolve(assetsDir, 'agentdock-bouncing-ball.webp'));
cpSync(resolve(serverRoot, 'src/lark/assets/kitten-avatar.png'), resolve(assetsDir, 'kitten-avatar.png'));
cpSync(resolve(serverRoot, 'src/lark/assets/SVG-SPINNERS-LICENSE.txt'), resolve(assetsDir, 'SVG-SPINNERS-LICENSE.txt'));
cpSync(resolve(serverRoot, 'src/lark-avatar/protocol/lark.proto'), resolve(serverRoot, 'dist/lark.proto'));
