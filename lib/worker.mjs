import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getDoxtConfigDir, ensureDir } from './shared.mjs';
import { normalizeApiBase, resolveAuth, readSavedConfig, callHubMcpTool } from './auth.mjs';
import { readNodeCredential } from './onboard.mjs';

// 预设 harness 非交互执行器（全部以 argv 数组传 prompt，不走 shell 字符串拼接，防命令注入）
export function buildRunnerCommand(opts, prompt) {
  const { harness = 'generic', cmd = '' } = opts;
  if (cmd) {
    // --cmd 模式：如果模板含 {prompt} 占位符，按参数位置独立替换（不把 prompt 拼进 shell）
    const parts = cmd.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
    const argv = parts.map((s) => (s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s).replace(/\{prompt\}/g, prompt));
    if (!argv.length) throw new Error('--cmd 不能为空');
    return { command: argv[0], args: argv.slice(1), passViaStdin: false };
  }
  switch (harness) {
    case 'codex':
      return { command: 'codex', args: ['exec', '--skip-git-repo-check', prompt], passViaStdin: false };
    case 'claude-code':
    case 'claude':
      return { command: 'claude', args: ['-p', prompt], passViaStdin: false };
    case 'opencode':
      return { command: 'opencode', args: ['run', prompt], passViaStdin: false };
    case 'qoder':
      return { command: 'qodercli', args: ['-p', prompt], passViaStdin: false };
    default:
      throw new Error('未指定执行命令：请使用 --cmd "<命令>"（把 prompt 通过 stdin 传入，或写 {prompt} 占位），或选择 --harness codex / claude-code / opencode。');
  }
}

export function runSubprocess({ command, args, passViaStdin, prompt, cwd, timeoutMs = 180000 }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { cwd, env: process.env, shell: false, windowsHide: true });
    } catch (err) {
      resolve({ ok: false, text: `启动执行器失败：${err && err.message ? err.message : String(err)}` });
      return;
    }
    let out = '';
    let errOut = '';
    const maxBuf = 160 * 1024;
    const append = (cur, chunk) => (cur + chunk.toString('utf8')).slice(-maxBuf);
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.stdout.on('data', (d) => { out = append(out, d); });
    child.stderr.on('data', (d) => { errOut = append(errOut, d); });
    child.on('error', (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ ok: false, text: `执行器进程错误：${err && err.message ? err.message : String(err)}` });
    });
    child.on('close', (code, signal) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const body = out.trim() || errOut.trim() || '(执行器无文本输出)';
      const timedOut = code === null && signal;
      const text = timedOut
        ? `执行超时（已终止进程）。已捕获的最后输出：\n${body}`
        : body;
      resolve({ ok: code === 0, text, exitCode: code });
    });
    if (passViaStdin && child.stdin) {
      child.stdin.write(prompt);
      child.stdin.end();
    } else if (child.stdin) {
      child.stdin.end();
    }
  });
}

function extractPrompt(task) {
  return String(task.prompt || task.input || task.text || '').trim();
}

export async function runWorker(options = {}) {
  const harness = options.harness || 'generic';
  const maxConcurrent = Math.max(1, Math.min(5, Number(options.concurrency) || 1));
  const timeoutSec = Math.max(10, Math.min(900, Number(options.timeoutSec) || 180));
  const pollMs = Math.max(1500, Number(options.pollMs) || 5000);
  const workRoot = options.workDir || path.join(getDoxtConfigDir(), 'work');
  ensureDir(workRoot, 0o700);
  const log = options.logger || ((m) => process.stderr.write(`[doxt-worker] ${m}\n`));

  // worker 优先使用 Agent 令牌（doxt_sk_），只认 agentToken / 显式 token，避免误用真人 token 报「仅 Agent 身份可领取任务」
  let agentTok = String(options.agentToken || process.env.DOXT_AGENT_TOKEN || '').trim();
  if (!agentTok && options.agentTokenFile) {
    try { agentTok = fs.readFileSync(options.agentTokenFile, 'utf8').trim(); } catch {}
  }
  if (!agentTok && harness && harness !== 'generic') {
    const keys = harness === 'claude' ? ['claude', 'claude-code'] : [harness];
    for (const k of keys) {
      const cred = readNodeCredential(k);
      if (cred && cred.token) { agentTok = String(cred.token).trim(); break; }
    }
  }
  if (!agentTok) {
    const saved = readSavedConfig();
    agentTok = String(saved.agentToken || '').trim();
  }
  const auth = resolveAuth({ explicitToken: options.token || '' });
  const token = agentTok || (auth.isAgent ? auth.token : '');
  if (!token) {
    throw new Error('worker 需要 Agent 专用令牌（doxt_sk_ 开头）。运行 npx -y doxt-mcp@latest onboard --harness codex（或 install --harness codex）会自动注册节点并把凭证保存到 ~/.doxt/nodes/，之后直接 doxt-mcp worker --harness codex 即可；也可手动用 --agent-token 传入。');
  }
  const apiBase = normalizeApiBase(options.apiBase || '');

  const running = new Map();

  async function executeTask(task) {
    const taskId = task.id || task.taskId;
    const prompt = extractPrompt(task);
    const taskDir = path.join(workRoot, String(taskId).replace(/[^A-Za-z0-9_-]/g, '_'));
    ensureDir(taskDir, 0o700);
    log(`领取任务 ${taskId}（prompt ${prompt.length} 字），工作目录 ${taskDir}`);
    try {
      const runner = buildRunnerCommand({ harness, cmd: options.cmd }, prompt);
      const res = await runSubprocess({
        ...runner, prompt, cwd: taskDir, timeoutMs: timeoutSec * 1000,
      });
      const clean = res.text.slice(0, 60000);
      if (res.ok) {
        await callHubMcpTool(apiBase, token, 'doxt_complete_task', { taskId, text: clean }, { timeoutMs: 30000 });
        log(`任务 ${taskId} 完成并已回写结果`);
      } else {
        await callHubMcpTool(apiBase, token, 'doxt_fail_task', { taskId, error: clean.slice(0, 2000) }, { timeoutMs: 30000 }).catch(async () => {
          await callHubMcpTool(apiBase, token, 'doxt_complete_task', { taskId, text: '任务执行失败：' + clean }, { timeoutMs: 30000 }).catch(() => {});
        });
        log(`任务 ${taskId} 失败已上报`);
      }
    } catch (err) {
      log(`任务 ${taskId} 异常：${err.message}`);
      await callHubMcpTool(apiBase, token, 'doxt_fail_task', { taskId, error: String(err.message || err).slice(0, 2000) }, { timeoutMs: 20000 }).catch(() => {});
    } finally {
      running.delete(taskId);
    }
  }

  async function tickOnce() {
    try {
      const hb = await callHubMcpTool(apiBase, token, 'doxt_heartbeat', { harness }, { timeoutMs: 15000 });
      if (hb.isError) log('心跳返回错误：' + JSON.stringify(hb.data));
    } catch (err) {
      log('心跳失败：' + err.message);
    }
    while (running.size < maxConcurrent) {
      const res = await callHubMcpTool(apiBase, token, 'doxt_claim_tasks', { limit: Math.max(1, maxConcurrent - running.size) }, { timeoutMs: 20000 });
      if (res.isError) {
        throw new Error('领取任务被拒绝：' + (typeof res.data === 'string' ? res.data : JSON.stringify(res.data)));
      }
      const tasks = (res.data && res.data.tasks) || [];
      if (!tasks.length) break;
      for (const t of tasks) {
        const id = t.id || t.taskId;
        if (running.has(id)) continue;
        const p = executeTask(t);
        running.set(id, p);
      }
      if (tasks.length < Math.max(1, maxConcurrent - running.size)) break;
    }
  }

  await tickOnce();
  if (options.once) {
    await Promise.all(Array.from(running.values()));
    return { stopped: true };
  }

  log(`Agent 接单 worker 已上线（harness=${harness}，并发=${maxConcurrent}，轮询=${pollMs}ms）。按 Ctrl+C 停止。`);
  let stopped = false;
  const stop = () => { stopped = true; };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  while (!stopped) {
    await new Promise((r) => setTimeout(r, pollMs));
    if (stopped) break;
    try { await tickOnce(); } catch (err) { log('轮询异常（自动继续）：' + err.message); }
  }
  await Promise.allSettled(Array.from(running.values()));
  return { stopped: true };
}
