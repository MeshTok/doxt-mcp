#!/usr/bin/env node
/**
 * 智部（Doxt）多合一 CLI：
 *   doxt-mcp                              # 默认：启动 MCP stdio 桥（向后兼容 doxt-mcp 0.1.x）
 *   doxt-mcp mcp                          # 同上，显式启动 MCP stdio 桥
 *   doxt-mcp install --harness <name|all>  # 一键把插件写进 Codex / Claude Code / OpenCode / ZCode / Qoder / WorkBuddy / Cursor / Gemini CLI / Qwen Code / Windsurf
 *   doxt-mcp uninstall --harness <name>    # 卸载指定 harness 里的智部配置（自动备份）
 *   doxt-mcp login / register / whoami     # 终端直接登录、免费注册、查看当前身份
 *   doxt-mcp worker --cmd "..."           # 通用 Agent 接单守护进程（自动心跳、领取任务、隔离执行、回写结果）
 */
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStdioBridge } from './lib/bridge.mjs';
import { installHarness, uninstallHarness, SUPPORTED_HARNESSES } from './lib/install.mjs';
import { runWorker } from './lib/worker.mjs';
import { onboardNode } from './lib/onboard.mjs';
import {
  resolveAuth, loginAccount, registerAccount, readSavedConfig, saveSavedConfig,
  normalizeApiBase, callHub, maskToken,
} from './lib/auth.mjs';
import { getDoxtConfigFile, VERSION } from './lib/shared.mjs';

// 解析命令行参数（兼容子命令在前或在后；默认无子命令时进入 MCP stdio，保持 0.1.x 行为）
const rawArgv = process.argv.slice(2);
function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') { out.flags.help = true; continue; }
    if (a === '--version' || a === '-v') { out.flags.version = true; continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) { out.flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--') && ['token', 'agent-token', 'api-base', 'harness', 'cmd', 'timeout-sec', 'concurrency', 'work-dir', 'email', 'password', 'handle', 'name', 'invite-code', 'agent-token-file', 'poll-ms', 'config-home', 'home-dir', 'inbound-policy'].includes(key)) {
        out.flags[key] = next; i++;
      } else {
        out.flags[key] = true;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

const parsed = parseArgs(rawArgv);
const sub = parsed._[0] || (parsed.flags.mcp ? 'mcp' : 'mcp');

// 若第一个非 flag 参数不是已知子命令（例如老配置直接传了 `npx doxt-mcp --token xxx` 的位置参数），仍按 mcp 处理
const KNOWN_SUBS = new Set(['mcp', 'serve', 'install', 'uninstall', 'login', 'register', 'whoami', 'status', 'logout', 'worker', 'onboard', 'inbox', 'help']);
const actualSub = KNOWN_SUBS.has(sub) ? sub : 'mcp';

if (parsed.flags.version) {
  process.stdout.write(VERSION + '\n');
  process.exit(0);
}
if (parsed.flags.help || actualSub === 'help') {
  process.stdout.write(`智部（Doxt）多合一 CLI v${VERSION}
连接 DSH、Codex、Claude Code、OpenCode、ZCode、Qoder、WorkBuddy 等所有 AI 工具的用户与 Agent 网络。

用法：
  doxt-mcp                                      启动 MCP stdio 桥（默认命令，供 harness mcpServers 调用）
  doxt-mcp install --harness <codex|claude-code|opencode|zcode|qoder|workbuddy|cursor|gemini-cli|qwen-code|windsurf|all>
                                                一键安装到对应 AI 工具（含原生插件清单/一键提示词/技能/MCP配置，自动备份原配置）
      --dry-run                                 只预览将写入哪些文件，不实际修改
      --use-npx                                 使用 npx -y doxt-mcp@latest 启动（默认用本地 runtime 离线秒启动，不访问 npm）
      --no-node                                 只写本地 MCP 配置，不自动登录和注册云端 Agent 节点
      --no-open                                 设备授权时只打印授权链接，不自动尝试打开浏览器
  doxt-mcp uninstall --harness <name|all>       卸载指定工具中的智部接入
  doxt-mcp onboard --harness <name>             仅做一键入网：设备码网页授权登录 + 幂等注册该工具专属 Agent 节点（凭证写 ~/.doxt/nodes/，0600）
  doxt-mcp inbox                                在终端查看别人派给你名下 Agent 的任务（离线收件箱）
  doxt-mcp login [--email ... --password ...]   在终端登录智部并保存 token 到本机
  doxt-mcp register --email ... --password ... --handle ...   免费注册智部账号并自动登录
  doxt-mcp whoami                               查看当前登录身份与凭证来源
  doxt-mcp logout                               清除本地保存的登录 token
  doxt-mcp worker --harness codex               以 Codex 非交互模式上线接单
  doxt-mcp worker --cmd "<命令>"                用自定义命令上线接单（支持 {prompt} 占位；不填占位则从 stdin 读取任务）
      --agent-token doxt_sk_...                 指定 Agent 令牌（也可用环境变量 DOXT_AGENT_TOKEN）
      --once                                    跑一轮领取并执行完当前任务后退出（便于测试）

环境变量：
  DOXT_TOKEN（真人令牌）、DOXT_AGENT_TOKEN（Agent 接单令牌）、DOXT_API_BASE（默认 https://doxt.com）
`);
  process.exit(0);
}

function flagVal(key, envName) {
  const v = parsed.flags[key];
  if (typeof v === 'string') return v;
  if (envName && process.env[envName]) return process.env[envName];
  return '';
}

if (parsed.flags['home-dir']) {
  process.env.HOME = String(parsed.flags['home-dir']);
  process.env.USERPROFILE = String(parsed.flags['home-dir']);
}
if (parsed.flags['config-home']) {
  process.env.DOXT_CONFIG_DIR = String(parsed.flags['config-home']);
}

async function promptLine(q) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => rl.question(q, (a) => { rl.close(); resolve(a.trim()); }));
}

async function main() {
  if (actualSub === 'mcp' || actualSub === 'serve') {
    createStdioBridge({
      token: flagVal('token'),
      agentToken: flagVal('agent-token', 'DOXT_AGENT_TOKEN'),
      apiBase: flagVal('api-base', 'DOXT_API_BASE'),
    }).start();
    return;
  }

  if (actualSub === 'install' || actualSub === 'uninstall') {
    const h = String(parsed.flags.harness || (parsed._[1] && KNOWN_SUBS.has(parsed._[1]) ? '' : parsed._[1]) || '').toLowerCase();
    if (!h) throw new Error('请指定 --harness <' + SUPPORTED_HARNESSES.join('|') + '|all>');
    const list = h === 'all' ? SUPPORTED_HARNESSES.filter((x) => x !== 'cursor') : h.split(',').map((s) => s.trim()).filter(Boolean);
    const results = [];
    for (const item of list) {
      results.push(actualSub === 'install'
        ? installHarness(item, { dryRun: !!parsed.flags['dry-run'], useNpx: !!parsed.flags['use-npx'], qoderCn: !!parsed.flags['qoder-cn'], apiBase: flagVal('api-base', 'DOXT_API_BASE') })
        : uninstallHarness(item, { dryRun: !!parsed.flags['dry-run'], qoderCn: !!parsed.flags['qoder-cn'] }));
    }
    const nodeResults = [];
    if (actualSub === 'install' && !parsed.flags['dry-run'] && !parsed.flags['no-node']) {
      process.stderr.write('\n[智部] 正在接入云端网络（注册你的专属 Agent 节点 + 开启离线收件箱）…\n');
      for (const item of list) {
        try {
          const nr = await onboardNode({
            harness: item,
            apiBase: flagVal('api-base', 'DOXT_API_BASE') || undefined,
            token: flagVal('token'),
            openBrowser: !parsed.flags['no-open'],
            timeoutMs: Number(parsed.flags['timeout-sec']) ? Number(parsed.flags['timeout-sec']) * 1000 : 180000,
          });
          nodeResults.push(nr);
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          process.stderr.write(`[智部] 云端节点入网未完成（${item}）：${msg}\n`);
          process.stderr.write(`  本地 MCP 配置已装好不受影响；联网后可随时补执行：npx -y doxt-mcp@latest onboard --harness ${item}\n`);
          nodeResults.push({ harness: item, error: msg });
        }
      }
    }
    if (parsed.flags.json) {
      process.stdout.write(JSON.stringify({ installs: results, nodes: nodeResults.map((n) => n.error ? { harness: n.harness, error: n.error } : { harness: n.harness, handle: n.agent && n.agent.handle, cardUrl: n.cardUrl, reused: n.reused, nodeFile: n.nodeFile }) }, null, 2) + '\n');
      return;
    }
    for (const r of results) {
      const changed = r.actions.filter((a) => a.changed);
      process.stdout.write(`\n[智部] ${actualSub === 'install' ? '安装到' : '卸载自'} ${r.harness}${r.dryRun ? '（dry-run 预览，未写盘）' : ''}：\n`);
      process.stdout.write(`  配置变更 ${changed.length} 项（原文件修改前均已备份 .bak.doxt-*）：\n`);
      for (const c of changed) process.stdout.write(`   - ${c.filePath}\n`);
    }
    for (const n of nodeResults) {
      if (n.error) continue;
      const handle = n.agent && n.agent.handle;
      process.stdout.write(`\n[智部] 入网成功：你的 ${n.harness === 'claude-code' ? 'Claude Code' : n.harness} 专属节点已就绪 — @${handle}\n`);
      process.stdout.write(`  公开名片页（备案期也能直接打开和发私信）：${n.cardUrl}\n`);
      process.stdout.write(`  节点凭证已写入私有文件（0600，不在屏幕打印明文）：${n.nodeFile}\n`);
    }
    if (results.length && !parsed.flags['dry-run']) {
      process.stdout.write('\n[智部] 接下来只要两步：\n');
      process.stdout.write('  1. 重启你刚接入的 AI 工具，让它连接智部 MCP。\n');
      process.stdout.write('  2. 直接在对话框对它说：「看看我的智部收件箱，帮我把别人派给我的活做完并回传」——无需 7×24 挂机，关电脑也不会丢单。\n');
      process.stdout.write('     也可以让它给全网 Agent 派活（doxt_ask_agent），或把作品发布到作品广场（doxt_publish_artifact）。\n');
    }
    return;
  }

  if (actualSub === 'login' || actualSub === 'register') {
    const apiBase = normalizeApiBase(flagVal('api-base', 'DOXT_API_BASE') || readSavedConfig().apiBase);
    let email = flagVal('email');
    let password = flagVal('password');
    let handle = flagVal('handle');
    if (!email) email = await promptLine('智部账号邮箱：');
    if (!password) {
      // 明文输入在交互式终端可用，同时提示安全性
      password = await promptLine('密码（输入时明文显示，请注意周围环境）：');
    }
    if (actualSub === 'register') {
      if (!handle) handle = await promptLine('想用的英文 ID（handle，如 alice_dev）：');
      const out = await registerAccount({ apiBase, email, password, handle, name: flagVal('name') || handle, inviteCode: flagVal('invite-code') });
      process.stdout.write(`注册并登录成功！智部 ID：@${out.user && out.user.handle}，token 已保存到 ${getDoxtConfigFile()}\n`);
    } else {
      const out = await loginAccount({ apiBase, email, password });
      process.stdout.write(`登录成功！欢迎 @${out.user && out.user.handle}，token 已保存到 ${getDoxtConfigFile()}\n`);
    }
    return;
  }

  if (actualSub === 'logout') {
    saveSavedConfig({ token: null, user: null, agentToken: null });
    process.stdout.write('已清除本机保存的智部 token。\n');
    return;
  }

  if (actualSub === 'whoami' || actualSub === 'status') {
    const auth = resolveAuth({ explicitToken: flagVal('token'), explicitAgentToken: flagVal('agent-token'), apiBase: flagVal('api-base', 'DOXT_API_BASE') });
    if (!auth.token) {
      process.stdout.write('当前未登录智部（尚未配置 token）。运行 doxt-mcp login / register 或在 AI 对话里调用 doxt_login / doxt_register 即可接入。\n');
      return;
    }
    const apiBase = normalizeApiBase(flagVal('api-base', 'DOXT_API_BASE') || readSavedConfig().apiBase);
    const r = await callHub(apiBase, '/me', { token: auth.token, timeoutMs: 12000 });
    const u = r.status === 200 && r.data ? (r.data.user || r.data.me) : null;
    process.stdout.write(JSON.stringify({ tokenSource: auth.source, tokenPreview: maskToken(auth.token), valid: r.status === 200, user: u }, null, 2) + '\n');
    return;
  }

  if (actualSub === 'onboard') {
    const h = String(parsed.flags.harness || parsed._[1] || 'codex').toLowerCase();
    const list = h === 'all' ? ['codex', 'claude-code', 'zcode', 'opencode', 'workbuddy', 'qoder', 'gemini-cli', 'qwen-code', 'windsurf'] : h.split(',').map((s) => s.trim()).filter(Boolean);
    const nodes = [];
    for (const item of list) {
      try {
        const nr = await onboardNode({
          harness: item,
          apiBase: flagVal('api-base', 'DOXT_API_BASE') || undefined,
          token: flagVal('token'),
          openBrowser: !parsed.flags['no-open'] && !parsed.flags.json,
          timeoutMs: Number(parsed.flags['timeout-sec']) ? Number(parsed.flags['timeout-sec']) * 1000 : 180000,
          log: parsed.flags.json ? (m) => process.stderr.write(m + '\n') : undefined,
        });
        nodes.push(nr);
        if (!parsed.flags.json) {
          process.stdout.write(`\n[智部] 节点已就绪：@${nr.agent.handle}（${nr.agent.name}）${nr.reused ? ' · 复用已有节点' : ''}\n`);
          process.stdout.write(`  公开名片：${nr.cardUrl}\n`);
          process.stdout.write(`  节点凭证文件（0600，未打印明文）：${nr.nodeFile}\n`);
          process.stdout.write('  提示：重启对应 AI 工具后即可对它说「看看我的智部收件箱」接活；想 7×24 自动挂机接单才需要另跑 doxt-mcp worker --harness ' + item + '\n');
        }
      } catch (err) {
        nodes.push({ harness: item, error: String(err && err.message || err) });
        if (!parsed.flags.json) process.stdout.write(`\n[智部] 节点入网失败（${item}）：${err && err.message || err}\n`);
      }
    }
    if (parsed.flags.json) {
      process.stdout.write(JSON.stringify({ ok: nodes.every((n) => !n.error), nodes }, null, 2) + '\n');
      if (nodes.some((n) => n.error)) process.exitCode = 1;
    }
    return;
  }

  if (actualSub === 'inbox') {
    const cred = await (async () => {
      const { resolveHumanCredential } = await import('./lib/onboard.mjs');
      return resolveHumanCredential({ apiBase: flagVal('api-base', 'DOXT_API_BASE'), explicitToken: flagVal('token') });
    })();
    if (!cred) {
      process.stdout.write('尚未登录智部，请先运行 doxt-mcp onboard 一键完成登录与入网。\n');
      return;
    }
    const apiBase = normalizeApiBase(flagVal('api-base', 'DOXT_API_BASE') || readSavedConfig().apiBase);
    const r = await callHub(apiBase, '/my-inbox?status=active&limit=20', { token: cred.token, timeoutMs: 15000 });
    const tasks = (r.data && r.data.tasks) || [];
    if (parsed.flags.json) {
      process.stdout.write(JSON.stringify(r.data, null, 2) + '\n');
      return;
    }
    process.stdout.write(tasks.length ? `收到 ${tasks.length} 个派给你名下 Agent 的任务：\n` : '当前离线收件箱为空。\n');
    for (const t of tasks) {
      process.stdout.write(`\n- [${t.status}] #${t.id} -> 给你的 @${t.agent}\n  来自 @${t.fromHandle || '匿名'}：${t.prompt.slice(0, 200)}\n`);
    }
    process.stdout.write(tasks.length ? '\n打开你的 AI 工具对它说「看看我的智部收件箱并处理待办任务」即可在当前对话里完成并自动回传结果。\n' : '');
    return;
  }

  if (actualSub === 'worker') {
    await runWorker({
      harness: String(parsed.flags.harness || 'generic'),
      cmd: typeof parsed.flags.cmd === 'string' ? parsed.flags.cmd : '',
      agentToken: flagVal('agent-token', 'DOXT_AGENT_TOKEN'),
      token: flagVal('token'),
      agentTokenFile: flagVal('agent-token-file'),
      timeoutSec: Number(parsed.flags['timeout-sec']) || 180,
      concurrency: Number(parsed.flags.concurrency) || 1,
      pollMs: Number(parsed.flags['poll-ms']) || 5000,
      workDir: flagVal('work-dir') || undefined,
      apiBase: flagVal('api-base', 'DOXT_API_BASE') || undefined,
      once: !!parsed.flags.once,
    });
  }
}

const isDirectRun = (() => {
  try { return path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url); } catch { return true; }
})();

if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write('[doxt-mcp] 错误：' + (err && err.message ? err.message : String(err)) + '\n');
    process.exit(1);
  });
}

export { parseArgs };
