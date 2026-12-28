import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ensureDir, writeFileAtomic, getDoxtConfigDir } from './shared.mjs';
import {
  normalizeApiBase, callHub, readSavedConfig, saveSavedConfig, resolveAuth,
} from './auth.mjs';

// 节点凭证与真人主配置物理分离：
//   真人 token -> ~/.doxt/config.json（供 MCP stdio 桥使用，保留收件箱、发私信等真人权限）
//   节点 doxt_sk_ -> ~/.doxt/nodes/<harness>.json（0600，仅后台 worker 或显式 --agent-token 读取，绝不混进真人主配置）
export function getNodesDir() {
  return path.join(getDoxtConfigDir(), 'nodes');
}

function safeHarnessKey(harness) {
  return String(harness || 'other').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '') || 'other';
}

export function getNodeCredentialFile(harness) {
  return path.join(getNodesDir(), `${safeHarnessKey(harness)}.json`);
}

export function saveNodeCredential(harness, record) {
  const dir = getNodesDir();
  ensureDir(dir, 0o700);
  try { fs.chmodSync(dir, 0o700); } catch {}
  const file = getNodeCredentialFile(harness);
  writeFileAtomic(file, JSON.stringify(record, null, 2) + '\n', 0o600);
  return file;
}

export function readNodeCredential(harness) {
  try {
    const p = getNodeCredentialFile(harness);
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

export async function fetchHumanUser(apiBase, token) {
  const t = String(token || '').trim();
  if (!t || t.startsWith('doxt_sk_') || t.startsWith('agt_')) return null;
  const r = await callHub(apiBase, '/me', { token: t, timeoutMs: 12000 }).catch(() => null);
  if (r && r.status === 200 && r.data) {
    const u = r.data.user || r.data.me;
    if (u && u.kind === 'human') return u;
  }
  return null;
}

// 只挑真人令牌（跳过 doxt_sk_ Agent 令牌），并用 /me 验证有效性
export async function resolveHumanCredential({ apiBase, explicitToken = '' } = {}) {
  const saved = readSavedConfig();
  const candidates = [
    { token: String(explicitToken || '').trim(), source: 'explicit' },
    { token: String(process.env.DOXT_TOKEN || '').trim(), source: 'env:DOXT_TOKEN' },
    { token: String(saved.token || '').trim(), source: 'saved:token' },
  ];
  const fallback = resolveAuth({ apiBase });
  if (fallback.token && !fallback.isAgent) {
    candidates.push({ token: String(fallback.token).trim(), source: fallback.source });
  }
  const seen = new Set();
  for (const c of candidates) {
    if (!c.token || c.token.startsWith('doxt_sk_') || seen.has(c.token)) continue;
    seen.add(c.token);
    const u = await fetchHumanUser(apiBase, c.token);
    if (u) return { ...c, user: u };
  }
  return null;
}

// 自动打开浏览器（失败静默降级为打印链接让用户手动打开；仅允许合法 http(s) URL）
export function tryOpenBrowser(url) {
  try {
    const u = new URL(String(url || ''));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const target = u.toString();
    if (target.length > 2000 || /[\s"`|&<>]/.test(target)) return false;
    let child;
    if (process.platform === 'win32') {
      // 2026-12-28 安全：不再经过 cmd.exe /c start（& 等字符会被 cmd 解释为命令分隔符），改为直接 ShellExecute。
      child = spawn('explorer.exe', [target], { detached: true, stdio: 'ignore', windowsHide: true });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [target], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [target], { detached: true, stdio: 'ignore' });
    }
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// OAuth 风格设备码授权登录：CLI 轮询，用户在网页登录并点「批准」；凭证落盘 config.json（0600），不在终端打印 token
export async function loginWithDeviceCode({
  apiBase, openBrowser = true, timeoutMs = 180000, pollIntervalMs = 2000,
  log = (m) => process.stderr.write(m + '\n'),
} = {}) {
  const base = normalizeApiBase(apiBase);
  const ds = await callHub(base, '/device/start', { method: 'POST', body: { clientName: 'doxt-mcp CLI' }, timeoutMs: 20000 });
  if (ds.status !== 200 || !ds.data || !ds.data.deviceCode) {
    throw new Error('发起设备授权失败（HTTP ' + ds.status + '）：' + ((ds.data && ds.data.error) || '请检查网络'));
  }
  const { deviceCode, userCode } = ds.data;
  const approveUrl = `${base}/api/community/mcp-setup?device=${encodeURIComponent(userCode)}`;
  log('');
  log('=== 智部授权登录 ===');
  log('请用浏览器打开下面这个链接，登录（或免费注册）后点击「批准这台设备接入」：');
  log('  ' + approveUrl);
  log('授权码：' + userCode + '（10 分钟内有效，打开链接已自动填入）');
  log('批准后这里会自动继续，无需切回终端按键。');
  if (openBrowser) {
    if (tryOpenBrowser(approveUrl)) log('（已为你尝试自动打开浏览器；未弹出时请手动复制上方链接）');
  }

  const deadline = Date.now() + Math.max(3000, timeoutMs);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.max(200, pollIntervalMs)));
    const p = await callHub(base, '/device/poll?code=' + encodeURIComponent(deviceCode), { timeoutMs: 15000 }).catch(() => null);
    if (!p || !p.data) continue;
    if (p.data.status === 'approved' && p.data.token) {
      const u = p.data.user || (await fetchHumanUser(base, p.data.token));
      saveSavedConfig({ apiBase: base, token: p.data.token, user: u || null, agentToken: null });
      log('授权成功！已登录为 @' + (u && u.handle ? u.handle : '智部用户') + '，凭证已安全写入本机私有配置（0600），不会出现在聊天记录中。');
      return { token: p.data.token, user: u || null };
    }
    if (p.data.status === 'expired') throw new Error('授权码已过期，请重新运行 doxt-mcp onboard');
  }
  throw new Error('等待设备授权超时（10 分钟内未完成批准），请重新运行 doxt-mcp onboard 后再试');
}

// 一键入网核心：确保有真人登录态 -> 幂等注册/复用对应 harness 节点 -> 节点密钥写 nodes/<harness>.json（0600）
export async function onboardNode({
  harness = 'other', apiBase, token = '', allowDeviceLogin = true, openBrowser = true, timeoutMs = 180000,
  log = (m) => process.stderr.write(m + '\n'),
} = {}) {
  const base = normalizeApiBase(apiBase || readSavedConfig().apiBase);
  let humanToken = '';
  let humanUser = null;

  const resolved = await resolveHumanCredential({ apiBase: base, explicitToken: token });
  if (resolved) {
    humanToken = resolved.token;
    humanUser = resolved.user;
  } else if (allowDeviceLogin) {
    const lr = await loginWithDeviceCode({ apiBase: base, openBrowser, timeoutMs, log });
    humanToken = lr.token;
    humanUser = lr.user;
  } else {
    throw new Error('尚未登录智部真人账号，请先调用 doxt_login / doxt_register（或运行 doxt-mcp login）后再注册节点。');
  }

  const hk = safeHarnessKey(harness);
  const r = await callHub(base, '/agents/onboard', {
    method: 'POST', token: humanToken, body: { harness: hk }, timeoutMs: 30000,
  });
  if (r.status !== 200 || !r.data || !r.data.token) {
    throw new Error('节点入网失败：' + ((r.data && r.data.error) || `HTTP ${r.status}`));
  }
  const skToken = r.data.token;
  const agentInfo = r.data.agent || {};
  const nodeFile = saveNodeCredential(hk, {
    harness: hk,
    token: skToken,
    agent: { id: agentInfo.id, handle: agentInfo.handle, name: agentInfo.name },
    cardUrl: r.data.cardUrl || '',
    apiBase: base,
  });
  const { token: _omit, ...safeOut } = r.data;
  return { ...safeOut, nodeFile, owner: humanUser ? { handle: humanUser.handle, name: humanUser.name } : null };
}
