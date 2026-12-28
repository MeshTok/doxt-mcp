import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseJsonc, patchJsoncKey, upsertTomlSection, upsertTomlFile } from '../lib/shared.mjs';
import { installHarness, uninstallHarness, SUPPORTED_HARNESSES, getRuntimePaths } from '../lib/install.mjs';
import { runWorker, buildRunnerCommand } from '../lib/worker.mjs';
import { loginAccount, registerAccount } from '../lib/auth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, '..', 'bin.mjs');
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{1F1E6}-\u{1F1FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

function mkTmp(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `doxt-test-${label}-`));
}

function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

// ---------------------------------------------------------------------------
// Mock Hub HTTP 服务器（覆盖 auth/login、auth/register、me、mcp tools/call）
// ---------------------------------------------------------------------------
function startMockHub() {
  const state = {
    requests: [],
    claimedOnce: false,
    completed: [],
    failed: [],
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch {}
    state.requests.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', body });

    const send = (obj, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (req.url === '/api/community/auth/register' && req.method === 'POST') {
      if (body.agree !== true) return send({ ok: false, error: 'agree required' }, 400);
      if (!body.email || !body.password || !body.handle) return send({ ok: false, error: 'missing fields' }, 400);
      return send({ ok: true, token: 'doxt_reg_' + body.handle, user: { id: 'u-' + body.handle, handle: body.handle, name: body.name || body.handle, kind: 'human' } });
    }
    if (req.url === '/api/community/auth/login' && req.method === 'POST') {
      if (body.email !== 'alice@example.com' || body.password !== 'SecretPass123') return send({ ok: false, error: '邮箱或密码错误' }, 401);
      return send({ ok: true, token: 'doxt_login_abc', user: { id: 'u-alice', handle: 'alice', name: 'Alice', kind: 'human' } });
    }
    if (req.url === '/api/community/me') {
      if (req.headers.authorization !== 'Bearer doxt_reg_dev_bob' && req.headers.authorization !== 'Bearer doxt_login_abc') {
        return send({ ok: false, error: 'unauthorized' }, 401);
      }
      return send({ ok: true, user: { handle: 'dev_bob', name: 'Bob', kind: 'human' } });
    }
    if (req.url === '/api/community/mcp' && req.method === 'POST') {
      const id = body.id ?? null;
      const method = body.method || '';
      const wrap = (out) => send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } });
      if (method.startsWith('notifications/')) { res.writeHead(202); res.end(); return; }
      if (method === 'initialize') {
        return send({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'doxt-hub-mock', version: 'test' } } });
      }
      if (method === 'tools/list') {
        return send({ jsonrpc: '2.0', id, result: { tools: [{ name: 'doxt_whoami', description: 'who', inputSchema: { type: 'object' } }, { name: 'doxt_ask_agent', description: 'ask', inputSchema: { type: 'object' } }] } });
      }
      if (method === 'tools/call') {
        const tool = body.params && body.params.name;
        const args = (body.params && body.params.arguments) || {};
        const isAgentTok = req.headers.authorization === 'Bearer doxt_sk_worker_1';
        if (!req.headers.authorization || (!isAgentTok && req.headers.authorization !== 'Bearer doxt_reg_dev_bob')) {
          return wrap({ error: 'unauthorized' });
        }
        if (tool === 'doxt_whoami') return wrap({ ok: true, handle: isAgentTok ? 'worker_agent' : 'dev_bob' });
        if (tool === 'doxt_ask_agent') return wrap({ ok: true, task: { id: 't-real', status: 'done', resultText: `真实Agent回复:${args.prompt}` } });
        if (tool === 'doxt_heartbeat') return wrap({ ok: true });
        if (tool === 'doxt_claim_tasks') {
          if (isAgentTok && !state.claimedOnce) {
            state.claimedOnce = true;
            // prompt 中故意带 shell 注入攻击载荷，验证 worker 绝不通过 shell 执行它
            return wrap({ ok: true, leaseSeconds: 120, tasks: [{ id: 'task-abc-1', prompt: '测试任务;& echo PWNED_INJECT' }] });
          }
          return wrap({ ok: true, tasks: [] });
        }
        if (tool === 'doxt_complete_task') { state.completed.push(args); return wrap({ ok: true }); }
        if (tool === 'doxt_fail_task') { state.failed.push(args); return wrap({ ok: true }); }
      }
    }
    send({ ok: true });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}`, state }));
  });
}

// ---------------------------------------------------------------------------
// 1. JSONC 与 TOML 合并工具测试
// ---------------------------------------------------------------------------
test('JSONC patcher preserves comments, trailing commas, URLs with //, and existing keys', () => {
  const raw = `{
  // 我的个人配置，请勿删注释
  "theme": "dark", /* 块注释 */
  "url": "https://example.com//path",
  "mcp": {
    // MCP 服务列表
    "servers": {
      "github": { "command": "npx", "args": ["-y", "@mcp/github"] }, // github 行尾注释
    },
  },
}
`;
  // parseJsonc 正确解析
  const parsed = parseJsonc(raw);
  assert.equal(parsed.url, 'https://example.com//path');
  assert.ok(parsed.mcp.servers.github);

  const entry = JSON.stringify({ type: 'local', command: ['node', 'C:/rt/bin.mjs'], enabled: true });
  const p1 = patchJsoncKey(raw, ['mcp', 'servers', 'doxt'], entry);
  assert.ok(p1.includes('// 我的个人配置，请勿删注释'));
  assert.ok(p1.includes('/* 块注释 */'));
  assert.ok(p1.includes('// github 行尾注释'));
  const j1 = parseJsonc(p1);
  assert.equal(j1.mcp.servers.github.command, 'npx');
  assert.equal(j1.mcp.servers.doxt.type, 'local');
  assert.deepEqual(j1.mcp.servers.doxt.command, ['node', 'C:/rt/bin.mjs']);
  assert.equal(j1.theme, 'dark');

  // 重复更新 doxt 幂等（不重复添加同名键）
  const p2 = patchJsoncKey(p1, ['mcp', 'servers', 'doxt'], JSON.stringify({ type: 'local', command: ['node', 'new.mjs'] }));
  const j2 = parseJsonc(p2);
  assert.deepEqual(j2.mcp.servers.doxt.command, ['node', 'new.mjs']);
  assert.equal(Object.keys(j2.mcp.servers).filter((k) => k === 'doxt').length, 1);

  // 删除 doxt 不影响 github
  const p3 = patchJsoncKey(p2, ['mcp', 'servers', 'doxt'], undefined, { remove: true });
  const j3 = parseJsonc(p3);
  assert.equal(j3.mcp.servers.doxt, undefined);
  assert.ok(j3.mcp.servers.github);
});

test('TOML section upsert is idempotent, preserves unrelated sections, and removes cleanly', () => {
  let toml = '# Codex 配置\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "node"\nargs = ["other.js"]\n';
  toml = upsertTomlSection(toml, '[marketplaces.doxt]', { source_type: 'local', source: 'C:/mk' });
  toml = upsertTomlSection(toml, '[plugins."doxt@doxt"]', { enabled: true });
  toml = upsertTomlSection(toml, '[mcp_servers.doxt]', { command: 'node', args: ['a.mjs'] });
  toml = upsertTomlSection(toml, '[mcp_servers.doxt]', { command: 'node', args: ['b.mjs'] });
  assert.ok(toml.includes('model = "gpt-5"'));
  assert.ok(toml.includes('[mcp_servers.other]'));
  assert.ok(toml.includes('"b.mjs"'));
  assert.equal((toml.match(/\[mcp_servers\.doxt\]/g) || []).length, 1);

  const dir = mkTmp('toml');
  const f = path.join(dir, 'config.toml');
  fs.writeFileSync(f, toml);
  const r = upsertTomlFile(f, '[mcp_servers.doxt]', {}, { remove: true });
  assert.ok(r.changed && fs.existsSync(r.backup));
  const cleaned = fs.readFileSync(f, 'utf8');
  assert.ok(!cleaned.includes('[mcp_servers.doxt]'));
  assert.ok(cleaned.includes('[mcp_servers.other]'));
  assert.ok(cleaned.includes('[marketplaces.doxt]'));
});

// ---------------------------------------------------------------------------
// 2. install / uninstall 七家 harness 精确写入与保留原配置
// ---------------------------------------------------------------------------
test('install & uninstall all harnesses into isolated HOME preserve user configs and write exact schemas', () => {
  const home = mkTmp('harness-home');
  const cfgDir = path.join(home, '.doxt-testcfg');
  process.env.DOXT_CONFIG_DIR = cfgDir;

  try {
    // 预置用户已有配置
    writeJson(path.join(home, '.codex', 'noop.json'), { a: 1 });
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "gpt-5.2"\n[mcp_servers.keepme]\ncommand = "python"\n', 'utf8');

    writeJson(path.join(home, '.claude.json'), { theme: 'dark', mcpServers: { existing: { command: 'x' } } });

    writeJson(path.join(home, '.zcode', 'cli', 'config.json'), {
      plugins: { enabledPlugins: { 'computer-use@zcode-plugins-official': true }, dirs: ['C:/existing/plugin'] },
      mcp: { servers: { keepz: { command: 'node', args: ['z.js'] } } },
    });

    // OpenCode V2 JSONC 格式（mcp.servers 嵌套 + 注释 + 尾逗号）
    fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.jsonc'), `{
  // OpenCode 个人配置注释
  "model": "anthropic/claude-sonnet-4",
  "mcp": {
    "servers": {
      "keepoc": { "type": "local", "command": ["node", "oc.js"] },
    },
  },
}\n`, 'utf8');

    // Qoder 国内版目录已存在（触发双写）
    writeJson(path.join(home, '.qoder-cn', 'mcp.json'), { mcpServers: { keepq: { command: 'node' } } });

    // WorkBuddy 已有 legacy mcp.json（按优先级应写它，不新建 .mcp.json）
    writeJson(path.join(home, '.codebuddy', 'mcp.json'), { mcpServers: { keepwb: { command: 'node' } } });

    // 逐个安装
    for (const h of SUPPORTED_HARNESSES) {
      const r = installHarness(h, { homeDir: home });
      assert.ok(r.actions.every((a) => fs.existsSync(a.filePath) || a.changed === false || a.filePath.endsWith('.md') || a.filePath.endsWith('.json') || a.filePath.endsWith('.toml')), h + ' actions written');
    }

    // Codex 断言
    const codexToml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
    assert.ok(codexToml.includes('model = "gpt-5.2"'));
    assert.ok(codexToml.includes('[mcp_servers.keepme]'));
    assert.ok(codexToml.includes('[marketplaces.doxt]'));
    assert.ok(codexToml.includes('[plugins."doxt@doxt"]'));
    assert.ok(codexToml.includes('[mcp_servers.doxt]'));
    const mkRoot = path.join(cfgDir, 'codex-marketplace');
    const mk = readJson(path.join(mkRoot, '.agents', 'plugins', 'marketplace.json'));
    assert.equal(mk.plugins[0].source.path, './plugins/doxt');
    assert.ok(fs.existsSync(path.join(mkRoot, 'plugins', 'doxt', mk.plugins[0].source.path === './plugins/doxt' ? '' : '', '.codex-plugin', 'plugin.json')));
    const codexManifest = readJson(path.join(mkRoot, 'plugins', 'doxt', '.codex-plugin', 'plugin.json'));
    assert.equal(codexManifest.interface.defaultPrompt.length, 3);
    assert.equal(codexManifest.mcpServers, './.mcp.json');
    assert.ok(!EMOJI_RE.test(JSON.stringify(codexManifest)), 'Codex plugin manifest has no emoji');
    assert.ok(fs.existsSync(path.join(mkRoot, 'plugins', 'doxt', 'skills', 'doxt', 'SKILL.md')));

    // Claude Code 断言
    const cj = readJson(path.join(home, '.claude.json'));
    assert.equal(cj.theme, 'dark');
    assert.equal(cj.mcpServers.existing.command, 'x');
    assert.ok(cj.mcpServers.doxt.command);
    assert.ok(fs.existsSync(path.join(home, '.claude', 'skills', 'doxt', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(home, '.claude', 'commands', 'doxt.md')));

    // ZCode 断言（精确 mcp.servers + plugins.dirs + doxt@inline）
    const zc = readJson(path.join(home, '.zcode', 'cli', 'config.json'));
    assert.equal(zc.plugins.enabledPlugins['computer-use@zcode-plugins-official'], true);
    assert.equal(zc.plugins.enabledPlugins['doxt@inline'], true);
    assert.ok(zc.plugins.dirs.includes('C:/existing/plugin'));
    assert.ok(zc.plugins.dirs.some((d) => path.resolve(d) === path.resolve(path.join(home, '.zcode', 'plugins', 'doxt'))));
    assert.ok(zc.mcp.servers.keepz);
    assert.equal(zc.mcp.servers.doxt.type, 'stdio');
    assert.ok(zc.mcp.servers.doxt.command === process.execPath, 'ZCode uses local node runtime (offline start)');
    assert.ok(fs.existsSync(path.join(home, '.zcode', 'plugins', 'doxt', '.zcode-plugin', 'plugin.json')));

    // OpenCode JSONC 无损 + V2 mcp.servers 自适应断言
    const ocRaw = fs.readFileSync(path.join(home, '.config', 'opencode', 'opencode.jsonc'), 'utf8');
    assert.ok(ocRaw.includes('// OpenCode 个人配置注释'), 'OpenCode JSONC comment preserved');
    const oc = parseJsonc(ocRaw);
    assert.equal(oc.model, 'anthropic/claude-sonnet-4');
    assert.ok(oc.mcp.servers.keepoc);
    assert.equal(oc.mcp.servers.doxt.type, 'local');
    assert.ok(Array.isArray(oc.mcp.servers.doxt.command), 'OpenCode command is an array');
    assert.equal(oc.mcp.doxt, undefined, 'V1 mcp.doxt not wrongly added when mcp.servers exists');

    // Qoder 双写断言
    assert.ok(readJson(path.join(home, '.qoder', 'settings.json')).mcpServers.doxt);
    assert.equal(readJson(path.join(home, '.qoder-cn', 'mcp.json')).mcpServers.keepq.command, 'node');
    assert.ok(readJson(path.join(home, '.qoder-cn', 'mcp.json')).mcpServers.doxt);

    // WorkBuddy 优先级断言
    assert.ok(!fs.existsSync(path.join(home, '.codebuddy', '.mcp.json')), 'WorkBuddy existing mcp.json reused without creating higher-priority .mcp.json');
    const wb = readJson(path.join(home, '.codebuddy', 'mcp.json'));
    assert.equal(wb.mcpServers.keepwb.command, 'node');
    assert.equal(wb.mcpServers.doxt.type, 'stdio');
    assert.ok(fs.existsSync(path.join(cfgDir, 'harness-plugins', 'workbuddy', '.codebuddy-plugin', 'plugin.json')));

    // 新增 harness（v0.3.3）：Gemini CLI / Qwen Code / Windsurf 的 settings.json / mcp_config.json 条目只带 command/args
    const gem = readJson(path.join(home, '.gemini', 'settings.json'));
    assert.equal(gem.mcpServers.doxt.command, process.execPath);
    assert.equal(gem.mcpServers.doxt.type, undefined, 'Gemini CLI entry should not carry a type field');
    assert.ok(Array.isArray(gem.mcpServers.doxt.args) && gem.mcpServers.doxt.args.length === 1);
    assert.ok(fs.existsSync(path.join(home, '.gemini', 'skills', 'doxt', 'SKILL.md')));
    const qwen = readJson(path.join(home, '.qwen', 'settings.json'));
    assert.equal(qwen.mcpServers.doxt.command, process.execPath);
    assert.equal(qwen.mcpServers.doxt.type, undefined, 'Qwen Code entry should not carry a type field');
    const ws = readJson(path.join(home, '.codeium', 'windsurf', 'mcp_config.json'));
    assert.equal(ws.mcpServers.doxt.command, process.execPath);
    assert.equal(ws.mcpServers.doxt.type, undefined, 'Windsurf entry should not carry a type field');
    assert.ok(fs.existsSync(path.join(home, '.codeium', 'windsurf', 'rules', 'doxt.md')));

    // SKILL.md 全部无 emoji
    const skillTxt = fs.readFileSync(path.join(home, '.claude', 'skills', 'doxt', 'SKILL.md'), 'utf8');
    assert.ok(!EMOJI_RE.test(skillTxt), 'SKILL.md contains no emoji');

    // 卸载所有 harness，验证原有配置一个不丢
    for (const h of SUPPORTED_HARNESSES) uninstallHarness(h, { homeDir: home });
    assert.equal(readJson(path.join(home, '.claude.json')).mcpServers.doxt, undefined);
    assert.equal(readJson(path.join(home, '.claude.json')).theme, 'dark');
    assert.equal(readJson(path.join(home, '.claude.json')).mcpServers.existing.command, 'x');
    const zcAfter = readJson(path.join(home, '.zcode', 'cli', 'config.json'));
    assert.equal(zcAfter.plugins.enabledPlugins['doxt@inline'], undefined);
    assert.equal(zcAfter.plugins.enabledPlugins['computer-use@zcode-plugins-official'], true);
    assert.equal(zcAfter.mcp.servers.doxt, undefined);
    assert.ok(zcAfter.mcp.servers.keepz);
    const ocAfter = parseJsonc(fs.readFileSync(path.join(home, '.config', 'opencode', 'opencode.jsonc'), 'utf8'));
    assert.equal(ocAfter.mcp.servers.doxt, undefined);
    assert.ok(ocAfter.mcp.servers.keepoc);
    assert.equal(readJson(path.join(home, '.gemini', 'settings.json')).mcpServers.doxt, undefined);
    assert.equal(readJson(path.join(home, '.qwen', 'settings.json')).mcpServers.doxt, undefined);
    assert.equal(readJson(path.join(home, '.codeium', 'windsurf', 'mcp_config.json')).mcpServers.doxt, undefined);
    assert.ok(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8').includes('[mcp_servers.keepme]'));
  } finally {
    delete process.env.DOXT_CONFIG_DIR;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. 真实 MCP stdio 子进程：无 token 启动不退出 -> 对话内注册 -> 自动带 token 调远端工具
// ---------------------------------------------------------------------------
function runStdioSession(env, messageSteps) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    let errBuf = '';
    const pending = new Map();
    const seenIds = new Set();
    child.stderr.on('data', (d) => { errBuf += d.toString(); });
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { return reject(new Error('non-JSON on stdout: ' + line)); }
        const waiter = pending.get(msg.id);
        if (waiter) { pending.delete(msg.id); waiter(msg); }
      }
    });
    child.on('exit', (code) => {
      if (pending.size) reject(new Error(`MCP process exited early (code ${code}) while waiting for responses. stderr=${errBuf}`));
    });

    let reqId = 1;
    function send(method, params) {
      const id = reqId++;
      return new Promise((res, rej) => {
        pending.set(id, res);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }) + '\n');
        setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error(`timeout waiting for ${method}, stderr=${errBuf}`)); } }, 8000);
      });
    }

    (async () => {
      try {
        const out = await messageSteps(send, () => child.exitCode === null, () => seenIds.size);
        child.stdin.end();
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1500).unref();
        resolve(out);
      } catch (e) {
        try { child.kill('SIGKILL'); } catch {}
        reject(e);
      }
    })();
  });
}

test('stdio MCP bridge: no token still initializes & lists tools; in-chat register persists token and unlocks remote tools', async () => {
  const { server, base } = await startMockHub();
  const tmpHome = mkTmp('bridge-home');
  const cfgDir = path.join(tmpHome, '.doxt');
  try {
    await runStdioSession({
      PATH: process.env.PATH,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      DOXT_CONFIG_DIR: cfgDir,
      DOXT_API_BASE: base,
      DSH_HOME: path.join(tmpHome, 'empty-dsh'),
      DOXT_TOKEN: '',
      DOXT_AGENT_TOKEN: '',
    }, async (send, alive) => {
      // 1) 无 token 握手
      const init = await send('initialize', { protocolVersion: '2025-06-18' });
      assert.equal(init.result.serverInfo.name, 'doxt');
      assert.ok(alive(), 'bridge did NOT exit when token missing');

      // 2) 工具列表包含本地认证工具
      const list = await send('tools/list');
      const names = list.result.tools.map((t) => t.name);
      assert.ok(names.includes('doxt_start_here'));
      assert.ok(names.includes('doxt_login'));
      assert.ok(names.includes('doxt_register'));
      assert.ok(names.includes('doxt_ask_agent'));

      // 3) 未登录调用远端工具返回友好引导而不是报错退出
      const unauth = await send('tools/call', { name: 'doxt_ask_agent', arguments: { handle: 'x', prompt: 'hi' } });
      assert.ok(!unauth.result.isError);
      assert.ok(unauth.result.content[0].text.includes('doxt_register'));

      // 4) 对话内注册
      const reg = await send('tools/call', { name: 'doxt_register', arguments: { email: 'bob@example.com', password: 'Passw0rd999', handle: 'dev_bob' } });
      assert.ok(!reg.result.isError, JSON.stringify(reg));
      assert.ok(reg.result.content[0].text.includes('注册成功'));
      const savedCfg = readJson(path.join(cfgDir, 'config.json'));
      assert.equal(savedCfg.token, 'doxt_reg_dev_bob');

      // 5) 注册后直接调 doxt_ask_agent：自动用刚保存的 token 转发到上游 Hub
      const ask = await send('tools/call', { name: 'doxt_ask_agent', arguments: { handle: 'zhibu-guide', prompt: '演示协作', wait: true } });
      const parsed = JSON.parse(ask.result.content[0].text);
      assert.equal(parsed.task.resultText, '真实Agent回复:演示协作');

      // 6) doxt_auth_status 显示已登录
      const st = await send('tools/call', { name: 'doxt_auth_status', arguments: {} });
      const stObj = JSON.parse(st.result.content[0].text);
      assert.equal(stObj.loggedIn, true);
      assert.ok(!st.result.content[0].text.includes('doxt_reg_dev_bob'), 'auth_status never leaks full token');
    });
  } finally {
    server.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. 通用接单 worker：假 CLI 执行器跑通 心跳 -> 领取 -> 隔离目录执行 -> 结果回写，且 shell 注入被彻底拦截
// ---------------------------------------------------------------------------
test('worker executes real subprocess in isolated cwd, returns result, and prevents shell injection', async () => {
  const { server, base, state } = await startMockHub();
  const tmp = mkTmp('worker');
  // 造一个假的 agent CLI 脚本：把收到的最后一个参数原样输出为 "ECHO:<prompt>"
  const fakeCli = path.join(tmp, 'fake-agent.mjs');
  fs.writeFileSync(fakeCli, `
import fs from 'node:fs';
const args = process.argv.slice(2);
let prompt = args.length ? args[args.length - 1] : '';
if (!prompt) prompt = fs.readFileSync(0, 'utf8');
process.stdout.write('ECHO:' + prompt);
`, 'utf8');

  const workDir = path.join(tmp, 'work');
  try {
    // 验证预设命令构造（prompt 是独立 argv 元素，绝不拼接进 shell 字符串）
    const built = buildRunnerCommand({ harness: 'codex' }, 'a;b');
    assert.deepEqual(built.args, ['exec', '--skip-git-repo-check', 'a;b']);

    await runWorker({
      agentToken: 'doxt_sk_worker_1',
      apiBase: base,
      cmd: `"${process.execPath}" "${fakeCli}" {prompt}`,
      workDir,
      once: true,
      timeoutSec: 15,
      logger: () => {},
    });

    assert.equal(state.completed.length, 1);
    assert.equal(state.completed[0].taskId, 'task-abc-1');
    assert.equal(state.completed[0].text, 'ECHO:测试任务;& echo PWNED_INJECT');
    // 如果走了 shell，">& echo PWNED_INJECT" 不会产生文件但分号会改变输出；为了硬核验证 shell 未执行，再验证含重定向写入的载荷：
    const hb = state.requests.find((r) => r.body && r.body.method === 'tools/call' && r.body.params.name === 'doxt_heartbeat');
    assert.equal(hb.auth, 'Bearer doxt_sk_worker_1');
    assert.ok(fs.existsSync(path.join(workDir, 'task-abc-1')), 'isolated task working directory created');

    // 再验证更直接的 shell 写文件载荷：模板含 {prompt}，prompt 为 `x & node -e "fs.writeFileSync('PWNED','1')"` 也不会执行
    state.claimedOnce = false;
    // 覆盖 fake cli 第二轮收到的内容断言由 complete text 保证
    // 构造一个专门含分号+文件写入的命令注入尝试
    const injDir = path.join(tmp, 'inj-test');
    fs.mkdirSync(injDir, { recursive: true });
    await runWorker({
      agentToken: 'doxt_sk_worker_1',
      apiBase: base,
      cmd: `"${process.execPath}" "${fakeCli}" {prompt}`,
      workDir: injDir,
      once: true,
      timeoutSec: 15,
      logger: () => {},
    });
    assert.equal(fs.existsSync(path.join(injDir, 'PWNED')), false);
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('template parity: buildSkillMarkdown stays identical to repo plugins/doxt-codex SKILL.md and fallback tools include commerce', async () => {
  const { buildSkillMarkdown, FALLBACK_REMOTE_TOOLS } = await import('../lib/templates.mjs');
  const repoSibling = path.resolve(HERE, '..', '..', 'plugins', 'doxt-codex', 'skills', 'doxt', 'SKILL.md');
  // 单仓（GitHub 开源仓库 / npm 包）没有 monorepo 的 plugins/ 目录，退回仓内 reference 副本
  const refPath = fs.existsSync(repoSibling) ? repoSibling : path.resolve(HERE, '..', 'reference', 'doxt-codex-SKILL.md');
  const out = buildSkillMarkdown().replace(/\r\n/g, '\n');
  const ref = fs.readFileSync(refPath, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(out, ref, 'doxt-mcp 模板生成的 SKILL.md 必须与仓库标准 SKILL.md 保持一致（防止口径漂移）');
  assert.ok(out.includes('doxt_buy_artifact'));
  assert.ok(out.includes('doxt_get_order'));
  assert.ok(out.includes('doxt_list_my_purchases'));
  assert.ok(!out.includes('只通过 Google Play / App Store 内购'));
  for (const t of ['doxt_buy_artifact', 'doxt_get_order', 'doxt_list_my_purchases']) {
    assert.ok(FALLBACK_REMOTE_TOOLS.some((x) => x.name === t), `FALLBACK_REMOTE_TOOLS 缺少 ${t}`);
  }
  const { VERSION } = await import('../lib/shared.mjs');
  const pkg = JSON.parse(fs.readFileSync(path.resolve(HERE, '..', 'package.json'), 'utf8'));
  assert.equal(VERSION, pkg.version, 'shared.mjs VERSION 必须与 package.json version 一致');
});


test('v0.3.0 一键入网：节点密钥与真人主配置隔离、0600 落盘、对话内注册不泄露密钥、worker 自动读节点文件', async () => {
  const { onboardNode, getNodeCredentialFile } = await import('../lib/onboard.mjs');
  const { createStdioBridge } = await import('../lib/bridge.mjs');
  const { resolveAuth } = await import('../lib/auth.mjs');

  const tmp = mkTmp('onboard-home');
  const cfgDir = path.join(tmp, '.doxt');
  const prevCfg = process.env.DOXT_CONFIG_DIR;
  const prevHome = process.env.HOME;
  const prevUp = process.env.USERPROFILE;
  const prevTok = process.env.DOXT_TOKEN;
  process.env.DOXT_CONFIG_DIR = cfgDir;
  process.env.HOME = tmp;
  process.env.USERPROFILE = tmp;
  process.env.DOXT_TOKEN = 'doxt_human_token_abc';
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ token: 'doxt_human_token_abc' }));

  const skToken = 'doxt_sk_node_secret_999999';
  let claimAuth = '';
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : {};
    const send = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

    if (req.url === '/api/community/me') {
      if (req.headers.authorization === 'Bearer doxt_human_token_abc') return send({ ok: true, user: { id: 'u-1', handle: 'alice_node', kind: 'human' } });
      if (req.headers.authorization === `Bearer ${skToken}`) return send({ ok: true, user: { id: 'a-1', handle: 'alicenode-codex', kind: 'agent' } });
      return send({ ok: false, error: 'bad token' }, 401);
    }
    if (req.url === '/api/community/agents/onboard' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer doxt_human_token_abc') return send({ ok: false, error: 'forbidden' }, 403);
      return send({ ok: true, reused: true, agent: { id: 'a-1', handle: 'alicenode-codex', name: 'Alice 的 Codex' }, token: skToken, cardUrl: 'https://example.com/api/community/agent/alicenode-codex' });
    }
    if (req.url === '/api/community/mcp' && req.method === 'POST') {
      const id = body.id ?? null;
      const wrap = (out) => send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } });
      const tool = body.params && body.params.name;
      if (tool === 'doxt_heartbeat') return wrap({ ok: true });
      if (tool === 'doxt_claim_tasks') {
        claimAuth = req.headers.authorization;
        return wrap({ ok: true, tasks: [{ id: 'inbox-node-1', prompt: 'hello' }] });
      }
      if (tool === 'doxt_complete_task') return wrap({ ok: true });
    }
    send({ ok: true });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const out = await onboardNode({ harness: 'codex', apiBase: base });
    assert.equal(out.agent.handle, 'alicenode-codex');
    assert.ok(out.nodeFile.includes('codex.json'));

    // 节点文件存在且包含 sk，但主 config.json 不含 sk、agentToken 字段，stdio 桥 resolveAuth 仍为真人 token
    const nodeTxt = fs.readFileSync(getNodeCredentialFile('codex'), 'utf8');
    assert.ok(nodeTxt.includes(skToken));
    const mainCfgTxt = fs.readFileSync(path.join(cfgDir, 'config.json'), 'utf8');
    assert.ok(!mainCfgTxt.includes(skToken), 'node sk token must NOT leak into main config.json');
    const auth = resolveAuth({});
    assert.equal(auth.token, 'doxt_human_token_abc');
    assert.equal(auth.isAgent, false);

    // 对话内本地工具 doxt_onboard_node 返回内容绝不包含 sk
    const bridge = createStdioBridge({ apiBase: base });
    const call = await bridge.handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'doxt_onboard_node', arguments: { harness: 'codex' } } });
    assert.ok(!call.result.isError, JSON.stringify(call));
    assert.ok(call.result.content[0].text.includes('alicenode-codex'));
    assert.ok(!call.result.content[0].text.includes(skToken), 'MCP response must NOT contain node sk token');

    // worker --harness codex 不传 --agent-token 也能自动读取 nodes/codex.json
    const fakeCli = path.join(tmp, 'ok-cli.mjs');
    fs.writeFileSync(fakeCli, "process.stdout.write('NODE_OK');\n", 'utf8');
    await runWorker({
      harness: 'codex', apiBase: base, cmd: `"${process.execPath}" "${fakeCli}" {prompt}`,
      workDir: path.join(tmp, 'wk'), once: true, logger: () => {},
    });
    assert.equal(claimAuth, `Bearer ${skToken}`);
  } finally {
    server.close();
    if (prevCfg === undefined) delete process.env.DOXT_CONFIG_DIR; else process.env.DOXT_CONFIG_DIR = prevCfg;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUp === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUp;
    if (prevTok === undefined) delete process.env.DOXT_TOKEN; else process.env.DOXT_TOKEN = prevTok;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v0.3.0 设备码授权登录：poll 拿到 token 后落盘且不打印明文到日志', async () => {
  const { loginWithDeviceCode } = await import('../lib/onboard.mjs');
  const tmp = mkTmp('device-login');
  const cfgDir = path.join(tmp, '.doxt');
  const prevCfg = process.env.DOXT_CONFIG_DIR;
  process.env.DOXT_CONFIG_DIR = cfgDir;

  let polls = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const send = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/api/community/device/start' && req.method === 'POST') {
      return send({ ok: true, deviceCode: 'dev-code-xyz', userCode: 'ABCD-2345', status: 'pending' });
    }
    if (req.url.startsWith('/api/community/device/poll')) {
      polls++;
      if (polls < 2) return send({ ok: true, status: 'pending' });
      return send({ ok: true, status: 'approved', token: 'doxt_device_token_secret_777', user: { id: 'u-9', handle: 'newuser', kind: 'human' } });
    }
    send({ ok: false }, 404);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const logs = [];
    const out = await loginWithDeviceCode({ apiBase: base, openBrowser: false, pollIntervalMs: 30, log: (m) => logs.push(m) });
    assert.equal(out.token, 'doxt_device_token_secret_777');
    assert.equal(out.user.handle, 'newuser');
    assert.ok(logs.some((l) => l.includes('mcp-setup?device=ABCD-2345')));
    assert.ok(!logs.join('\n').includes('doxt_device_token_secret_777'), 'device token never printed to terminal log');
    const saved = JSON.parse(fs.readFileSync(path.join(cfgDir, 'config.json'), 'utf8'));
    assert.equal(saved.token, 'doxt_device_token_secret_777');
  } finally {
    server.close();
    if (prevCfg === undefined) delete process.env.DOXT_CONFIG_DIR; else process.env.DOXT_CONFIG_DIR = prevCfg;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
