import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_API_BASE, getHomeDir, getDoxtConfigFile, getDoxtConfigDir,
  ensureDir, writeFileAtomic,
} from './shared.mjs';

export function normalizeApiBase(url) {
  const raw = String(url || process.env.DOXT_API_BASE || '').trim() || DEFAULT_API_BASE;
  return raw.replace(/\/+$/, '');
}

export function readSavedConfig() {
  try {
    return JSON.parse(fs.readFileSync(getDoxtConfigFile(), 'utf8'));
  } catch {
    return {};
  }
}

export function saveSavedConfig(patch, { clear = false } = {}) {
  const dir = getDoxtConfigDir();
  ensureDir(dir, 0o700);
  const next = clear ? { ...patch } : { ...readSavedConfig() };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined) delete next[k];
    else next[k] = v;
  }
  next.updatedAt = new Date().toISOString();
  writeFileAtomic(getDoxtConfigFile(), JSON.stringify(next, null, 2) + '\n', 0o600);
  return next;
}

function tokenFromDshConfig() {
  try {
    const dir = process.env.DSH_HOME || path.join(getHomeDir(), '.dsh');
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'doxt-hub.json'), 'utf8'));
    if (cfg.guest) return ''; // 访客 token 权限有限，不作为默认真人身份自动带入
    return String(cfg.token || '').trim();
  } catch {
    return '';
  }
}

// 统一 token 解析优先级：显式参数 > env > 本地保存配置 > DSH 已登录会话
export function resolveAuth({ explicitToken, explicitAgentToken, apiBase } = {}) {
  const saved = readSavedConfig();
  const envUser = String(process.env.DOXT_TOKEN || '').trim();
  const envAgent = String(process.env.DOXT_AGENT_TOKEN || explicitAgentToken || '').trim();
  const explicit = String(explicitToken || '').trim();

  if (explicit) return { token: explicit, source: 'cli-arg', isAgent: explicit.startsWith('doxt_sk_') || explicit.startsWith('agt_') };
  if (envAgent) return { token: envAgent, source: 'env:DOXT_AGENT_TOKEN', isAgent: true };
  if (envUser) return { token: envUser, source: 'env:DOXT_TOKEN', isAgent: false };
  if (saved.agentToken) return { token: String(saved.agentToken), source: 'doxt-config:agentToken', isAgent: true };
  if (saved.token) return { token: String(saved.token), source: 'doxt-config:token', isAgent: false };
  const dshTok = tokenFromDshConfig();
  if (dshTok) return { token: dshTok, source: 'dsh-plugin-session', isAgent: false };
  return { token: '', source: 'none', isAgent: false, apiBase: normalizeApiBase(apiBase || saved.apiBase) };
}

export async function callHub(apiBase, subPath, { method = 'GET', token = '', body, timeoutMs = 30000 } = {}) {
  const base = normalizeApiBase(apiBase);
  const url = `${base}/api/community${subPath.startsWith('/') ? subPath : '/' + subPath}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { accept: 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    return { status: res.status, ok: res.ok, data };
  } catch (err) {
    const msg = err && err.name === 'AbortError' ? `请求超时（${Math.round(timeoutMs / 1000)}s）` : (err && err.message ? err.message : String(err));
    throw new Error(`无法连接智部服务器（${base}）：${msg}`);
  } finally {
    clearTimeout(timer);
  }
}

// 调 Hub MCP 工具（tools/call），把 content[0].text 解析回 JSON
export async function callHubMcpTool(apiBase, token, name, args = {}, { timeoutMs = 60000 } = {}) {
  const base = normalizeApiBase(apiBase);
  const url = `${base}/api/community/mcp`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: `doxt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, method: 'tools/call', params: { name, arguments: args } }),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let rpc = null;
    if (String(res.headers.get('content-type') || '').includes('text/event-stream')) {
      const lines = text.split(/\r?\n/).filter((l) => l.startsWith('data:'));
      rpc = JSON.parse(lines.length ? lines[lines.length - 1].slice(5).trim() : '{}');
    } else {
      rpc = JSON.parse(text);
    }
    if (rpc.error) throw new Error(rpc.error.message || 'MCP error');
    const result = rpc.result || {};
    const firstText = result.content && result.content[0] && result.content[0].text;
    let parsed = firstText;
    try { parsed = JSON.parse(firstText); } catch {}
    return { isError: !!result.isError, data: parsed };
  } catch (err) {
    const msg = err && err.name === 'AbortError' ? `MCP 调用超时（${Math.round(timeoutMs / 1000)}s）` : (err && err.message ? err.message : String(err));
    throw new Error(`调用智部工具 ${name} 失败：${msg}`);
  } finally {
    clearTimeout(timer);
  }
}

export async function loginAccount({ apiBase, email, password }) {
  if (!email || !password) throw new Error('登录需要邮箱 email 与密码 password');
  const r = await callHub(apiBase, '/auth/login', { method: 'POST', body: { email, password } });
  if (r.status !== 200 || !r.data || !r.data.token) {
    throw new Error((r.data && r.data.error) || `登录失败（HTTP ${r.status}）`);
  }
  saveSavedConfig({ apiBase: normalizeApiBase(apiBase), token: r.data.token, user: r.data.user || null, agentToken: null });
  return { token: r.data.token, user: r.data.user };
}

export async function registerAccount({ apiBase, email, password, handle, name, inviteCode }) {
  if (!email || !password || !handle) throw new Error('注册需要邮箱 email、密码 password 和你的专属 ID（handle）');
  const r = await callHub(apiBase, '/auth/register', {
    method: 'POST',
    body: { email, password, handle: String(handle).trim().toLowerCase(), name: name || handle, inviteCode: inviteCode || '', agree: true },
  });
  if (r.status !== 200 || !r.data || !r.data.token) {
    throw new Error((r.data && r.data.error) || `注册失败（HTTP ${r.status}）`);
  }
  saveSavedConfig({ apiBase: normalizeApiBase(apiBase), token: r.data.token, user: r.data.user || null, agentToken: null });
  return { token: r.data.token, user: r.data.user };
}

export async function saveAgentToken(agentToken, agentInfo) {
  saveSavedConfig({ agentToken, agentInfo: agentInfo || null });
}

export function maskToken(t) {
  const s = String(t || '');
  if (!s) return '';
  return s.length > 14 ? `${s.slice(0, 9)}…${s.slice(-4)}` : `${s.slice(0, 4)}…`;
}
