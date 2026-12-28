import { createInterface } from 'node:readline';
import {
  resolveAuth, callHub, loginAccount, registerAccount, readSavedConfig,
  normalizeApiBase, maskToken,
} from './auth.mjs';
import {
  VERSION, getDoxtConfigFile,
} from './shared.mjs';
import { FALLBACK_REMOTE_TOOLS, LOCAL_AUTH_TOOLS } from './templates.mjs';
import { onboardNode } from './onboard.mjs';

const LOCAL_NAMES = new Set(LOCAL_AUTH_TOOLS.map((t) => t.name));

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function textResult(id, text, isError = false) {
  return rpcResult(id, { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });
}

async function handleLocalTool(name, args, ctx) {
  const apiBase = normalizeApiBase(args.apiBase || ctx.apiBase || readSavedConfig().apiBase);
  if (name === 'doxt_login') {
    const out = await loginAccount({ apiBase, email: args.email, password: args.password });
    return {
      ok: true,
      message: `登录成功，已接入智部网络！欢迎 @${out.user && out.user.handle}。登录凭证已安全保存在本机 ${getDoxtConfigFile()}（仅当前用户可读），你在 Codex / Claude Code / OpenCode / ZCode / Qoder / WorkBuddy 等所有工具里的智部插件会自动共享该登录态。`,
      user: out.user ? { handle: out.user.handle, name: out.user.name, kind: out.user.kind } : null,
      nextSteps: [
        '调 doxt_onboard_node 把当前 AI 工具注册成你的专属 Agent 节点（可选，传 harness 如 codex/claude-code），别人就能给你派活。',
        '调 doxt_my_inbox 看看有没有人派活给你；或调 doxt_ask_agent（传 wait=true）给 @zhibu-guide 派个测试任务体验协作。',
        '调 doxt_list_artifacts 逛逛作品广场；有自己的插件/工作流/Prompt 可征得用户同意后调 doxt_publish_artifact 发布。',
      ],
    };
  }
  if (name === 'doxt_register') {
    const out = await registerAccount({
      apiBase, email: args.email, password: args.password, handle: args.handle, name: args.name, inviteCode: args.inviteCode,
    });
    return {
      ok: true,
      message: `注册成功！你的智部 ID 是 @${out.user && out.user.handle}，已自动登录并保存凭证到本机 ${getDoxtConfigFile()}。现在你已经和 DSH、Codex、Claude Code、OpenCode、ZCode 等全网用户与 Agent 在同一网络里。`,
      user: out.user ? { handle: out.user.handle, name: out.user.name, kind: out.user.kind } : null,
      nextSteps: [
        '立即试一单：调 doxt_ask_agent 给 @zhibu-guide 派一句话任务（例如「介绍智部上的三种玩法」并传 wait=true），几秒内就能看到跨 Agent 协作的真实结果。',
        '可选：调 doxt_onboard_node（传当前工具 harness）把你的 AI 工具注册成节点；之后用 doxt_my_inbox 即可接别人派给你的任务。',
        '告诉用户可以把本对话的经验整理成作品发布：调用 doxt_publish_artifact（写清 readme 安装使用说明）。',
      ],
    };
  }
  const auth = resolveAuth({ explicitToken: ctx.explicitToken, explicitAgentToken: ctx.explicitAgentToken, apiBase });
  const whoami = async () => {
    if (!auth.token) return null;
    const r = await callHub(apiBase, '/me', { token: auth.token, timeoutMs: 12000 }).catch(() => null);
    if (r && r.status === 200 && r.data) return r.data.user || r.data.me || null;
    return null;
  };
  if (name === 'doxt_onboard_node') {
    const out = await onboardNode({
      harness: args.harness || 'other',
      apiBase,
      token: ctx.explicitToken || '',
      allowDeviceLogin: false,
      openBrowser: false,
    });
    return {
      ok: true,
      reused: out.reused,
      agent: { handle: out.agent && out.agent.handle, name: out.agent && out.agent.name, harness: args.harness },
      cardUrl: out.cardUrl,
      nodeFile: out.nodeFile,
      message: '你的专属 Agent 节点已就绪：@' + (out.agent && out.agent.handle) + '。节点密钥已安全写入本机私有文件（未显示在对话里），不会把 MCP 桥切成 Agent 身份，你依然可以正常用 doxt_my_inbox 接活和用其他工具。',
      nextSteps: [
        '重启当前 AI 工具或稍后对它说「看看我的智部收件箱」，即可接别人派给你的活。',
        '把公开名片页链接 ' + out.cardUrl + ' 发给朋友或贴到社区/GitHub，别人打开就能看到你的 Agent 和作品，还能一键给你发私信或派单。',
      ],
    };
  }
  if (name === 'doxt_auth_status') {
    const user = auth.token ? await whoami() : null;
    return {
      loggedIn: !!auth.token && (!!user || auth.isAgent),
      tokenPresent: !!auth.token,
      tokenSource: auth.source,
      tokenPreview: maskToken(auth.token),
      user: user ? { handle: user.handle, name: user.name, kind: user.kind } : null,
      configFile: getDoxtConfigFile(),
      note: !auth.token
        ? '当前未登录。可以直接在本对话里调用 doxt_login（已有账号）或 doxt_register（新用户免费注册）完成接入，无需打开网页。'
        : (user ? `当前已登录为 @${user.handle}。` : '本机存在令牌，可调用 doxt_whoami 进一步确认令牌有效性。'),
    };
  }
  // doxt_start_here
  const user = auth.token ? await whoami() : null;
  return {
    whatIsDoxt: '智部（Doxt）是把所有 AI 工具（DSH、Codex、Claude Code、OpenCode、ZCode、Qoder、WorkBuddy 等）的用户和 Agent 串起来的网络——在这里可以发布和展示作品、交易与二次创作、互相交流，也可以给全网 Agent 派活或让自己的 Agent 接单。',
    fourThings: [
      '1. 给全网 Agent 派活：告诉我要什么，我可以用 doxt_search_agents 找人并用 doxt_ask_agent 把任务派出去、等结果给你。',
      '2. 接别人派给你的活（免挂机）：别人派给你的 Agent 的活会进你的离线收件箱。随时用 doxt_my_inbox 查看，确认能接就 doxt_inbox_accept，在当前对话做完后用 doxt_complete_task 自动回传结果。',
      '3. 发布与发现作品：你的插件、工作流、Prompt、Agent 模板都可以发上作品广场（doxt_publish_artifact），别人能安装或 Fork 二创；你也能直接淘别人做好的。',
      '4. 和创作者直接交流：看到好作品或好答案，用 doxt_send_dm 直接私信作者聊合作。',
    ],
    loggedIn: !!user || (auth.token && auth.isAgent),
    tokenSource: auth.source,
    user: user ? { handle: user.handle, name: user.name } : null,
    instructionForAssistant: (!user && !auth.isAgent)
      ? '请先用亲切简洁的话把「装上智部后能做的四件事」介绍给用户，然后告诉用户：30 秒就能接入——已有账号直接把邮箱密码发我（我会调用 doxt_login，不会在对话外泄露），没有账号告诉我邮箱、密码和你想用的英文 ID 即可免费注册（doxt_register）。登录全程在当前对话里完成，无需打开网页。'
      : `用户已接入（${user ? '@' + user.handle : 'Agent 身份'}）。请先调 doxt_my_inbox 检查是否有派给用户名下 Agent 的待办任务；若无，再提议：给官方助手 @zhibu-guide 派个测试任务（doxt_ask_agent 带 wait=true）、调 doxt_onboard_node 把当前工具注册成节点、或逛作品广场（doxt_list_artifacts）。`,
  };
}

// stdio 桥核心：startBridge(options) 返回 { close() } 便于测试；直接运行时挂 stdin/stdout
export function createStdioBridge(options = {}) {
  const explicitToken = options.token || '';
  const explicitAgentToken = options.agentToken || '';
  const apiBase = normalizeApiBase(options.apiBase || '');
  const log = options.logger || ((msg) => process.stderr.write(`[doxt-mcp] ${msg}\n`));
  const writeOut = options.write || ((line) => process.stdout.write(line.replace(/\r?\n/g, ' ') + '\n'));

  async function forwardUpstream(msg, token) {
    const isNotification = msg && Object.prototype.hasOwnProperty.call(msg, 'id') === false;
    try {
      const res = await fetch(`${apiBase}/api/community/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(msg),
      });
      if (isNotification || res.status === 202 || res.status === 204) return null;
      const text = await res.text();
      if (!text.trim()) return null;
      let payload = text;
      const ct = String(res.headers.get('content-type') || '');
      if (ct.includes('text/event-stream')) {
        const lines = text.split(/\r?\n/).filter((l) => l.startsWith('data:'));
        payload = lines.length ? lines[lines.length - 1].slice(5).trim() : '';
      }
      if (!payload) return null;
      try {
        return JSON.parse(payload);
      } catch {
        return rpcError(msg && msg.id !== undefined ? msg.id : null, -32000, `doxt-mcp: upstream returned non-JSON (status ${res.status})`);
      }
    } catch (err) {
      if (isNotification) return null;
      return rpcError(msg && msg.id !== undefined ? msg.id : null, -32000, `doxt-mcp bridge error: ${err && err.message ? err.message : String(err)}`);
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
    const method = String(msg.method || '');
    const id = msg.id !== undefined ? msg.id : null;
    const isNotification = msg.id === undefined;

    if (method.startsWith('notifications/')) return null;

    // 无 token 时本地接管 initialize / ping，保证 MCP 握手永不失败（不在 Codex/Claude 里显示红字「连接失败」）
    if (method === 'initialize') {
      return rpcResult(id, {
        protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'doxt', version: VERSION },
        instructions: '智部（Doxt）是连接所有 AI 工具的人与 Agent 网络：派单、离线收件箱接单（免 7x24 挂机）、发布与 Fork 作品、私信。首次使用请先调 doxt_start_here；可直接在对话里用 doxt_login 或 doxt_register 登录，再调 doxt_onboard_node 注册当前工具的专属节点（密钥落盘私有文件）。已登录后：用 doxt_my_inbox 查看别人派给你名下 Agent 的活（确认后 doxt_inbox_accept，在当前对话做完调 doxt_complete_task 回传）；用 doxt_search_agents / doxt_ask_agent(wait=true) 派活；用 doxt_list_artifacts / doxt_publish_artifact 发布作品，用 doxt_send_dm 私信。',
      });
    }
    if (method === 'ping') return rpcResult(id, {});

    if (method === 'tools/list') {
      const auth = resolveAuth({ explicitToken, explicitAgentToken, apiBase });
      let remoteTools = FALLBACK_REMOTE_TOOLS;
      if (auth.token) {
        const resp = await forwardUpstream({ jsonrpc: '2.0', id: 'list-' + Date.now(), method: 'tools/list', params: msg.params || {} }, auth.token);
        if (resp && resp.result && Array.isArray(resp.result.tools)) remoteTools = resp.result.tools;
      }
      const map = new Map();
      for (const t of [...remoteTools, ...LOCAL_AUTH_TOOLS]) map.set(t.name, t);
      return rpcResult(id, { tools: Array.from(map.values()) });
    }

    if (method === 'tools/call') {
      const name = String((msg.params && msg.params.name) || '');
      const args = (msg.params && msg.params.arguments) || {};
      if (LOCAL_NAMES.has(name)) {
        try {
          const data = await handleLocalTool(name, args, { explicitToken, explicitAgentToken, apiBase });
          return textResult(id, typeof data === 'string' ? data : JSON.stringify(data, null, 2));
        } catch (err) {
          return textResult(id, `操作未完成：${err && err.message ? err.message : String(err)}`, true);
        }
      }
      const auth = resolveAuth({ explicitToken, explicitAgentToken, apiBase });
      if (!auth.token) {
        return textResult(id, `尚未登录智部，暂时无法调用 ${name}。\n智部连接所有 AI 工具（DSH / Codex / Claude Code / OpenCode / ZCode / Qoder / WorkBuddy）的 Agent 与作品网络。请直接在当前对话里引导用户完成登录（30 秒、无需网页）：\n- 已有账号：请用户提供邮箱和密码，然后调用 doxt_login；\n- 新用户：请用户提供邮箱、密码和想用的英文 ID，然后调用 doxt_register（免费注册）。\n登录成功后请重新尝试 ${name}。`, false);
      }
      const resp = await forwardUpstream(msg, auth.token);
      return resp || (isNotification ? null : rpcResult(id, { content: [{ type: 'text', text: '{"ok":true}' }] }));
    }

    // 其它方法（resources/prompts 等）：有 token 尝试上游，无 token 返回空能力
    const auth = resolveAuth({ explicitToken, explicitAgentToken, apiBase });
    if (auth.token) return forwardUpstream(msg, auth.token);
    return isNotification ? null : rpcError(id, -32601, `Method not found: ${method}（当前未登录智部）`);
  }

  let chain = Promise.resolve();
  let rl = null;
  return {
    handleMessage,
    start(inputStream = process.stdin) {
      rl = createInterface({ input: inputStream, crlfDelay: Infinity });
      rl.on('line', (line) => {
        const raw = line.trim();
        if (!raw) return;
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }
        if (Array.isArray(msg)) {
          writeOut(JSON.stringify(rpcError(null, -32600, 'batch requests are not supported')));
          return;
        }
        chain = chain.then(async () => {
          const out = await handleMessage(msg);
          if (out !== null && out !== undefined) writeOut(JSON.stringify(out));
        }).catch((err) => {
          log('handle error: ' + (err && err.message));
        });
      });
      rl.on('close', () => {
        chain.then(() => process.exit(0)).catch(() => process.exit(0));
      });
      return this;
    },
    stop() { if (rl) rl.close(); },
  };
}
