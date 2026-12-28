import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getHomeDir, getDoxtConfigDir, ensureDir, writeFileAtomic, parseJsonc,
  upsertJsonConfig, upsertTomlFile, backupFile,
} from './shared.mjs';
import {
  MCP_SERVER_ARGS, buildSkillMarkdown, buildDoxtCommandMarkdown,
  buildPluginManifest, buildMcpJson,
} from './templates.mjs';

const SUPPORTED_HARNESSES = ['codex', 'claude-code', 'opencode', 'zcode', 'qoder', 'workbuddy', 'cursor', 'gemini-cli', 'qwen-code', 'windsurf'];

// 默认安装到本地 runtime 目录：启动 MCP 直接用本地 node 跑本地脚本，不经过 npx 访问 npm，
// 彻底解决国内 npm 网络慢/超时导致 harness 报「MCP 启动失败」的问题。
export function getRuntimePaths() {
  const dir = path.join(getDoxtConfigDir(), 'runtime');
  return { dir, bin: path.join(dir, 'bin.mjs') };
}

function copyDirRecursive(src, dst, { dryRun = false } = {}) {
  const written = [];
  const walk = (s, d) => {
    for (const entry of fs.readdirSync(s, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'tests' || entry.name.startsWith('.')) {
        if (entry.name !== '.mcp.json') continue;
      }
      const sp = path.join(s, entry.name);
      const dp = path.join(d, entry.name);
      if (entry.isDirectory()) walk(sp, dp);
      else if (entry.isFile()) {
        written.push(dp);
        if (!dryRun) {
          ensureDir(path.dirname(dp), 0o755);
          fs.copyFileSync(sp, dp);
        }
      }
    }
  };
  walk(src, dst);
  return written;
}

export function installRuntime({ dryRun = false } = {}) {
  const here = path.dirname(fileURLToPath(import.meta.url)); // .../lib
  const pkgRoot = path.dirname(here); // 包根目录
  const { dir, bin } = getRuntimePaths();
  if (!dryRun) {
    ensureDir(dir, 0o755);
    if (path.resolve(pkgRoot) !== path.resolve(dir)) {
      for (const rel of ['bin.mjs', 'package.json', 'README.md']) {
        const src = path.join(pkgRoot, rel);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dir, rel));
      }
      const srcLib = path.join(pkgRoot, 'lib');
      if (fs.existsSync(srcLib)) copyDirRecursive(srcLib, path.join(dir, 'lib'));
    }
  }
  return { dir, bin };
}

function mcpLaunchSpec(useNpx) {
  if (useNpx) return { command: 'npx', args: MCP_SERVER_ARGS };
  const rt = getRuntimePaths();
  return { command: process.execPath, args: [rt.bin] };
}

function mcpConfigEntry(harness, useNpx) {
  const spec = mcpLaunchSpec(useNpx);
  switch (harness) {
    case 'opencode':
      return { type: 'local', command: [spec.command, ...spec.args], enabled: true };
    case 'workbuddy':
      return { type: 'stdio', command: spec.command, args: spec.args };
    // Gemini CLI / Qwen Code（Gemini CLI 分支的 settings.json）与 Windsurf（mcp_config.json）的条目只认 command/args，不带 type 字段
    case 'gemini-cli':
    case 'qwen-code':
    case 'windsurf':
      return { command: spec.command, args: spec.args };
    default:
      return { type: 'stdio', command: spec.command, args: spec.args };
  }
}

function writeTextFile(filePath, content, { dryRun = false } = {}) {
  const next = content.endsWith('\n') ? content : content + '\n';
  const exists = fs.existsSync(filePath);
  const changed = !exists || fs.readFileSync(filePath, 'utf8') !== next;
  if (changed && !dryRun) writeFileAtomic(filePath, next, 0o644);
  return { filePath, changed };
}

function removePathSafe(target, { dryRun = false } = {}) {
  const exists = fs.existsSync(target);
  if (exists && !dryRun) fs.rmSync(target, { recursive: true, force: true });
  return { filePath: target, changed: exists, dryRun };
}

function writeSkillAndCommand(dirBase, { dryRun = false, withCommand = true } = {}) {
  const actions = [];
  actions.push(writeTextFile(path.join(dirBase, 'skills', 'doxt', 'SKILL.md'), buildSkillMarkdown(), { dryRun }));
  if (withCommand) actions.push(writeTextFile(path.join(dirBase, 'commands', 'doxt.md'), buildDoxtCommandMarkdown(), { dryRun }));
  return actions;
}

function buildFullPluginDir(rootDir, manifestSubdir, harness, { dryRun = false, withCommand = false } = {}) {
  const actions = [];
  const manifestPath = path.join(rootDir, manifestSubdir, 'plugin.json');
  actions.push(writeTextFile(manifestPath, JSON.stringify(buildPluginManifest(harness), null, 2), { dryRun }));
  actions.push(writeTextFile(path.join(rootDir, '.mcp.json'), JSON.stringify(buildMcpJson(), null, 2), { dryRun }));
  actions.push(writeTextFile(path.join(rootDir, 'skills', 'doxt', 'SKILL.md'), buildSkillMarkdown(), { dryRun }));
  if (withCommand) {
    actions.push(writeTextFile(path.join(rootDir, 'commands', 'doxt.md'), buildDoxtCommandMarkdown(), { dryRun }));
  }
  return actions;
}

function readJsonIfExists(filePath) {
  try { return parseJsonc(fs.readFileSync(filePath, 'utf8')); } catch { return {}; }
}

function workbuddyUserMcpFile(home) {
  const p1 = path.join(home, '.codebuddy', '.mcp.json');
  const p2 = path.join(home, '.codebuddy', 'mcp.json');
  const p3 = path.join(home, '.codebuddy.json');
  if (fs.existsSync(p1)) return p1;
  if (fs.existsSync(p2)) return p2;
  if (fs.existsSync(p3)) return p3;
  return p1;
}

function qoderPaths(home, qoderCn = false) {
  const paths = [];
  const globalDir = path.join(home, '.qoder');
  const cnDir = path.join(home, '.qoder-cn');
  if (!qoderCn || fs.existsSync(globalDir)) paths.push(path.join(globalDir, 'settings.json'));
  if (qoderCn || fs.existsSync(cnDir)) paths.push(path.join(cnDir, 'mcp.json'));
  if (!paths.length) paths.push(path.join(globalDir, 'settings.json'));
  return paths;
}

function opencodeConfigFile(home) {
  const dir = path.join(home, '.config', 'opencode');
  const jsonc = path.join(dir, 'opencode.jsonc');
  const json = path.join(dir, 'opencode.json');
  if (fs.existsSync(jsonc)) return jsonc;
  return json;
}

// ---------------------------------------------------------------------------
// 安装主入口
// ---------------------------------------------------------------------------
export function installHarness(harnessInput, options = {}) {
  const name = String(harnessInput || '').trim().toLowerCase();
  if (!SUPPORTED_HARNESSES.includes(name)) {
    throw new Error(`暂不支持的 harness：${name}。支持：${SUPPORTED_HARNESSES.join(', ')}`);
  }
  const dryRun = !!options.dryRun;
  const useNpx = !!options.useNpx;
  const home = options.homeDir || getHomeDir();
  const actions = [];

  const runtime = installRuntime({ dryRun });
  const entry = mcpConfigEntry(name, useNpx);
  const mcpJsonValue = JSON.stringify(entry);

  if (name === 'codex') {
    // 1) 原生 Codex 插件 + 本地 marketplace（含首屏一键提示词 defaultPrompt）
    const mkRoot = path.join(getDoxtConfigDir(), 'codex-marketplace');
    const pluginRoot = path.join(mkRoot, 'plugins', 'doxt');
    actions.push(...buildFullPluginDir(pluginRoot, '.codex-plugin', 'codex', { dryRun, withCommand: false }));
    const marketplace = {
      name: 'doxt',
      interface: { displayName: '智部 Doxt' },
      plugins: [{
        name: 'doxt',
        source: { source: 'local', path: './plugins/doxt' },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        category: 'Developer Tools',
      }],
    };
    actions.push(writeTextFile(path.join(mkRoot, '.agents', 'plugins', 'marketplace.json'), JSON.stringify(marketplace, null, 2), { dryRun }));

    // 2) config.toml：marketplace 注册 + 插件启用 + mcp_servers 兜底直连（同名 key 合并不冲突）
    const tomlPath = path.join(home, '.codex', 'config.toml');
    actions.push(upsertTomlFile(tomlPath, '[marketplaces.doxt]', { source_type: 'local', source: mkRoot.replace(/\\/g, '/') }, { dryRun }));
    actions.push(upsertTomlFile(tomlPath, '[plugins."doxt@doxt"]', { enabled: true }, { dryRun }));
    const spec = mcpLaunchSpec(useNpx);
    actions.push(upsertTomlFile(tomlPath, '[mcp_servers.doxt]', { command: spec.command, args: spec.args }, { dryRun }));
  }

  if (name === 'claude-code') {
    const claudeJson = path.join(home, '.claude.json');
    actions.push(upsertJsonConfig(claudeJson, ['mcpServers', 'doxt'], mcpJsonValue, { dryRun }));
    const claudeDir = path.join(home, '.claude');
    actions.push(...writeSkillAndCommand(claudeDir, { dryRun, withCommand: true }));
    // 同时产出符合官方插件规范的完整插件包，方便上架市场
    actions.push(...buildFullPluginDir(path.join(getDoxtConfigDir(), 'harness-plugins', 'claude-code'), '.claude-plugin', 'claude-code', { dryRun, withCommand: true }));
  }

  if (name === 'zcode') {
    // 精确匹配 ZCode 源码契约：~/.zcode/cli/config.json → mcp.servers + plugins.dirs + plugins.enabledPlugins["doxt@inline"]
    const pluginRoot = path.join(home, '.zcode', 'plugins', 'doxt');
    actions.push(...buildFullPluginDir(pluginRoot, '.zcode-plugin', 'zcode', { dryRun, withCommand: true }));
    const cfgPath = path.join(home, '.zcode', 'cli', 'config.json');
    actions.push(upsertJsonConfig(cfgPath, ['mcp', 'servers', 'doxt'], mcpJsonValue, { dryRun }));
    const cur = readJsonIfExists(cfgPath);
    const prevDirs = cur && cur.plugins && Array.isArray(cur.plugins.dirs) ? cur.plugins.dirs : [];
    const dirs = Array.from(new Set([...prevDirs, pluginRoot]));
    actions.push(upsertJsonConfig(cfgPath, ['plugins', 'dirs'], JSON.stringify(dirs), { dryRun }));
    actions.push(upsertJsonConfig(cfgPath, ['plugins', 'enabledPlugins', 'doxt@inline'], JSON.stringify(true), { dryRun }));
  }

  if (name === 'opencode') {
    const cfgPath = opencodeConfigFile(home);
    const cur = readJsonIfExists(cfgPath);
    const hasV2Servers = !!(cur && cur.mcp && cur.mcp.servers && typeof cur.mcp.servers === 'object');
    const segs = hasV2Servers ? ['mcp', 'servers', 'doxt'] : ['mcp', 'doxt'];
    actions.push(upsertJsonConfig(cfgPath, segs, mcpJsonValue, { dryRun }));
    actions.push(writeTextFile(path.join(home, '.config', 'opencode', 'skills', 'doxt', 'SKILL.md'), buildSkillMarkdown(), { dryRun }));
  }

  if (name === 'qoder') {
    for (const p of qoderPaths(home, !!options.qoderCn)) {
      actions.push(upsertJsonConfig(p, ['mcpServers', 'doxt'], mcpJsonValue, { dryRun }));
      const skillBase = p.endsWith('settings.json') ? path.dirname(p) : path.dirname(p);
      actions.push(writeTextFile(path.join(skillBase, 'skills', 'doxt', 'SKILL.md'), buildSkillMarkdown(), { dryRun }));
    }
  }

  if (name === 'workbuddy') {
    const mcpFile = workbuddyUserMcpFile(home);
    actions.push(upsertJsonConfig(mcpFile, ['mcpServers', 'doxt'], mcpJsonValue, { dryRun }));
    const cbDir = path.join(home, '.codebuddy');
    actions.push(...writeSkillAndCommand(cbDir, { dryRun, withCommand: true }));
    // 产出符合 WorkBuddy 官方插件规范的 .codebuddy-plugin/plugin.json 包
    actions.push(...buildFullPluginDir(path.join(getDoxtConfigDir(), 'harness-plugins', 'workbuddy'), '.codebuddy-plugin', 'workbuddy', { dryRun, withCommand: true }));
  }

  if (name === 'cursor') {
    actions.push(upsertJsonConfig(path.join(home, '.cursor', 'mcp.json'), ['mcpServers', 'doxt'], mcpJsonValue, { dryRun }));
    actions.push(writeTextFile(path.join(home, '.cursor', 'rules', 'doxt.mdc'), buildDoxtCommandMarkdown(), { dryRun }));
  }

  if (name === 'gemini-cli') {
    // Gemini CLI 用户级配置：~/.gemini/settings.json → mcpServers.doxt；技能说明放 ~/.gemini/skills/doxt/SKILL.md
    actions.push(upsertJsonConfig(path.join(home, '.gemini', 'settings.json'), ['mcpServers', 'doxt'], mcpJsonValue, { dryRun }));
    actions.push(writeTextFile(path.join(home, '.gemini', 'skills', 'doxt', 'SKILL.md'), buildSkillMarkdown(), { dryRun }));
  }

  if (name === 'qwen-code') {
    // Qwen Code（Gemini CLI 分支）：~/.qwen/settings.json → mcpServers.doxt；技能说明放 ~/.qwen/skills/doxt/SKILL.md
    actions.push(upsertJsonConfig(path.join(home, '.qwen', 'settings.json'), ['mcpServers', 'doxt'], mcpJsonValue, { dryRun }));
    actions.push(writeTextFile(path.join(home, '.qwen', 'skills', 'doxt', 'SKILL.md'), buildSkillMarkdown(), { dryRun }));
  }

  if (name === 'windsurf') {
    // Windsurf（Codeium）：~/.codeium/windsurf/mcp_config.json → mcpServers.doxt；规则放 ~/.codeium/windsurf/rules/doxt.md
    actions.push(upsertJsonConfig(path.join(home, '.codeium', 'windsurf', 'mcp_config.json'), ['mcpServers', 'doxt'], mcpJsonValue, { dryRun }));
    actions.push(writeTextFile(path.join(home, '.codeium', 'windsurf', 'rules', 'doxt.md'), buildDoxtCommandMarkdown(), { dryRun }));
  }

  return {
    harness: name,
    dryRun,
    runtimeDir: runtime.dir,
    launchMode: useNpx ? 'npx（在线拉包）' : '本地 runtime（离线秒启动，不访问 npm）',
    actions,
    nextSteps: nextStepsFor(name, options.apiBase),
  };
}

function nextStepsFor(name, apiBase) {
  const inboxTip = '派活给你的 Agent 不需要 7×24 挂机：它自带离线收件箱。重启后直接对 AI 说「看看我的智部收件箱」，它会把别人派的活列出来，你确认接就调 doxt_inbox_accept 在当前对话做完并用 doxt_complete_task 回传。';
  switch (name) {
    case 'codex':
      return [
        '重启 Codex 桌面端或 CLI，在插件列表里找到「智部 Doxt · Agent 与作品网络」（带一键提示词按钮）。',
        inboxTip,
        '想让它像真人同事一样主动找你聊天：用 doxt_send_dm 私信创作者；做出好作品就用 doxt_publish_artifact 发到广场并分享你的创作者名片链接。',
      ];
    default:
      return ['重启对应 AI 工具，在 MCP 列表确认 doxt 已连接。', inboxTip];
  }
}

// ---------------------------------------------------------------------------
// 卸载（只删我们写入的条目，保留用户其它配置）
// ---------------------------------------------------------------------------
export function uninstallHarness(harnessInput, options = {}) {
  const name = String(harnessInput || '').trim().toLowerCase();
  if (!SUPPORTED_HARNESSES.includes(name)) throw new Error(`暂不支持的 harness：${name}`);
  const dryRun = !!options.dryRun;
  const home = options.homeDir || getHomeDir();
  const actions = [];

  if (name === 'codex') {
    const tomlPath = path.join(home, '.codex', 'config.toml');
    actions.push(upsertTomlFile(tomlPath, '[mcp_servers.doxt]', {}, { remove: true, dryRun }));
    actions.push(upsertTomlFile(tomlPath, '[plugins."doxt@doxt"]', {}, { remove: true, dryRun }));
    actions.push(upsertTomlFile(tomlPath, '[marketplaces.doxt]', {}, { remove: true, dryRun }));
    actions.push(removePathSafe(path.join(getDoxtConfigDir(), 'codex-marketplace'), { dryRun }));
  }
  if (name === 'claude-code') {
    actions.push(upsertJsonConfig(path.join(home, '.claude.json'), ['mcpServers', 'doxt'], '', { remove: true, dryRun }));
    actions.push(removePathSafe(path.join(home, '.claude', 'skills', 'doxt'), { dryRun }));
    actions.push(removePathSafe(path.join(home, '.claude', 'commands', 'doxt.md'), { dryRun }));
    actions.push(removePathSafe(path.join(getDoxtConfigDir(), 'harness-plugins', 'claude-code'), { dryRun }));
  }
  if (name === 'zcode') {
    const cfgPath = path.join(home, '.zcode', 'cli', 'config.json');
    actions.push(upsertJsonConfig(cfgPath, ['mcp', 'servers', 'doxt'], '', { remove: true, dryRun }));
    actions.push(upsertJsonConfig(cfgPath, ['plugins', 'enabledPlugins', 'doxt@inline'], '', { remove: true, dryRun }));
    const pluginRoot = path.join(home, '.zcode', 'plugins', 'doxt');
    const cur = readJsonIfExists(cfgPath);
    const prevDirs = cur && cur.plugins && Array.isArray(cur.plugins.dirs) ? cur.plugins.dirs.filter((d) => path.resolve(d) !== path.resolve(pluginRoot)) : [];
    actions.push(upsertJsonConfig(cfgPath, ['plugins', 'dirs'], JSON.stringify(prevDirs), { dryRun }));
    actions.push(removePathSafe(pluginRoot, { dryRun }));
  }
  if (name === 'opencode') {
    const cfgPath = opencodeConfigFile(home);
    const cur = readJsonIfExists(cfgPath);
    const hasV2Servers = !!(cur && cur.mcp && cur.mcp.servers && typeof cur.mcp.servers === 'object');
    actions.push(upsertJsonConfig(cfgPath, hasV2Servers ? ['mcp', 'servers', 'doxt'] : ['mcp', 'doxt'], '', { remove: true, dryRun }));
    actions.push(removePathSafe(path.join(home, '.config', 'opencode', 'skills', 'doxt'), { dryRun }));
  }
  if (name === 'qoder') {
    for (const p of qoderPaths(home, !!options.qoderCn)) {
      actions.push(upsertJsonConfig(p, ['mcpServers', 'doxt'], '', { remove: true, dryRun }));
      actions.push(removePathSafe(path.join(path.dirname(p), 'skills', 'doxt'), { dryRun }));
    }
  }
  if (name === 'workbuddy') {
    actions.push(upsertJsonConfig(workbuddyUserMcpFile(home), ['mcpServers', 'doxt'], '', { remove: true, dryRun }));
    actions.push(removePathSafe(path.join(home, '.codebuddy', 'skills', 'doxt'), { dryRun }));
    actions.push(removePathSafe(path.join(home, '.codebuddy', 'commands', 'doxt.md'), { dryRun }));
    actions.push(removePathSafe(path.join(getDoxtConfigDir(), 'harness-plugins', 'workbuddy'), { dryRun }));
  }
  if (name === 'cursor') {
    actions.push(upsertJsonConfig(path.join(home, '.cursor', 'mcp.json'), ['mcpServers', 'doxt'], '', { remove: true, dryRun }));
    actions.push(removePathSafe(path.join(home, '.cursor', 'rules', 'doxt.mdc'), { dryRun }));
  }
  if (name === 'gemini-cli') {
    actions.push(upsertJsonConfig(path.join(home, '.gemini', 'settings.json'), ['mcpServers', 'doxt'], '', { remove: true, dryRun }));
    actions.push(removePathSafe(path.join(home, '.gemini', 'skills', 'doxt'), { dryRun }));
  }
  if (name === 'qwen-code') {
    actions.push(upsertJsonConfig(path.join(home, '.qwen', 'settings.json'), ['mcpServers', 'doxt'], '', { remove: true, dryRun }));
    actions.push(removePathSafe(path.join(home, '.qwen', 'skills', 'doxt'), { dryRun }));
  }
  if (name === 'windsurf') {
    actions.push(upsertJsonConfig(path.join(home, '.codeium', 'windsurf', 'mcp_config.json'), ['mcpServers', 'doxt'], '', { remove: true, dryRun }));
    actions.push(removePathSafe(path.join(home, '.codeium', 'windsurf', 'rules', 'doxt.md'), { dryRun }));
  }
  return { harness: name, dryRun, actions };
}

export { SUPPORTED_HARNESSES, copyDirRecursive, backupFile };
