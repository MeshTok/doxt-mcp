import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const VERSION = '0.3.4';
export const DEFAULT_API_BASE = 'https://doxt.com';

export function getHomeDir() {
  return process.env.HOME || process.env.USERPROFILE || os.homedir();
}

export function getDoxtConfigDir() {
  return process.env.DOXT_CONFIG_DIR || path.join(getHomeDir(), '.doxt');
}

export function getDoxtConfigFile() {
  return path.join(getDoxtConfigDir(), 'config.json');
}

export function expandHome(p) {
  if (!p) return p;
  const h = getHomeDir();
  if (p === '~') return h;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(h, p.slice(2));
  return p;
}

export function ensureDir(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode });
}

export function writeFileAtomic(filePath, content, mode = 0o600) {
  ensureDir(path.dirname(filePath), 0o755);
  const tmp = `${filePath}.doxt-tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
  try { fs.chmodSync(tmp, mode); } catch {}
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, mode); } catch {}
}

export function backupFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const bak = `${filePath}.bak.doxt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(filePath, bak);
  // 只保留最近 5 份备份
  try {
    const dir = path.dirname(filePath);
    const base = path.basename(filePath) + '.bak.doxt-';
    const all = fs.readdirSync(dir).filter((n) => n.startsWith(base)).sort();
    while (all.length > 5) {
      fs.rmSync(path.join(dir, all.shift()), { force: true });
    }
  } catch {}
  return bak;
}

// ---------------------------------------------------------------------------
// JSONC 状态机：仅去除字符串之外的注释与尾逗号（空格填充保持位置），用于解析
// ---------------------------------------------------------------------------
export function stripJsonc(raw) {
  let out = '';
  let i = 0;
  let inStr = false;
  let inLine = false;
  let inBlock = false;
  const n = raw.length;
  while (i < n) {
    const c = raw[i];
    const next = raw[i + 1];
    if (inLine) {
      if (c === '\n' || c === '\r') { inLine = false; out += c; } else out += ' ';
      i++;
      continue;
    }
    if (inBlock) {
      if (c === '*' && next === '/') { inBlock = false; out += '  '; i += 2; } else { out += (c === '\n' || c === '\r') ? c : ' '; i++; }
      continue;
    }
    if (inStr) {
      out += c;
      if (c === '\\' && i + 1 < n) { out += next; i += 2; continue; }
      if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === '/' && next === '/') { inLine = true; out += '  '; i += 2; continue; }
    if (c === '/' && next === '*') { inBlock = true; out += '  '; i += 2; continue; }
    out += c;
    i++;
  }
  // 去尾逗号：在非字符串位置把 ,（后面只有空白就到 } 或 ]）替换为空格
  let res = '';
  inStr = false;
  const stripped = out;
  for (let j = 0; j < stripped.length; j++) {
    const ch = stripped[j];
    if (inStr) {
      res += ch;
      if (ch === '\\' && j + 1 < stripped.length) { res += stripped[j + 1]; j++; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; res += ch; continue; }
    if (ch === ',') {
      let k = j + 1;
      while (k < stripped.length && /\s/.test(stripped[k])) k++;
      if (stripped[k] === '}' || stripped[k] === ']') { res += ' '; continue; }
    }
    res += ch;
  }
  return res;
}

export function parseJsonc(raw) {
  const t = String(raw || '').trim();
  if (!t) return {};
  return JSON.parse(stripJsonc(t));
}

// ---------------------------------------------------------------------------
// 无损 JSONC 对象键值注入器：保留所有注释、空白、其它键的原始格式。
// 支持嵌套路径如 ['mcp', 'servers']。仅修改目标键对应的精确字节区间。
// ---------------------------------------------------------------------------
function tokenizeJsonc(raw) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const n = raw.length;
  while (i < n) {
    const c = raw[i];
    if (c === '\n') { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && raw[i + 1] === '/') {
      i += 2;
      while (i < n && raw[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && raw[i + 1] === '*') {
      i += 2;
      while (i < n && !(raw[i] === '*' && raw[i + 1] === '/')) { if (raw[i] === '\n') line++; i++; }
      i += 2;
      continue;
    }
    if (c === '"') {
      const start = i;
      i++;
      while (i < n && raw[i] !== '"') {
        if (raw[i] === '\\') i += 2; else i++;
      }
      i++; // skip closing quote
      tokens.push({ type: 'string', start, end: i, value: JSON.parse(raw.slice(start, i)) });
      continue;
    }
    if (c === '{' || c === '}' || c === '[' || c === ']' || c === ',' || c === ':') {
      tokens.push({ type: c, start: i, end: i + 1 });
      i++;
      continue;
    }
    // number / true / false / null
    const start = i;
    while (i < n && !/[\s{}\[\],:]/.test(raw[i])) {
      if (raw[i] === '/' && (raw[i + 1] === '/' || raw[i + 1] === '*')) break;
      i++;
    }
    tokens.push({ type: 'literal', start, end: i, value: raw.slice(start, i) });
  }
  return tokens;
}

// 返回对象内某个 key 对应的 { keyStart, valueStart, valueEnd, commaAfterStart, commaAfterEnd, colonEnd }
// 以及对象的 { openBrace, closeBrace, entries }
function inspectObjectAt(tokens, objIndex) {
  if (!tokens[objIndex] || tokens[objIndex].type !== '{') throw new Error('expected object');
  let depth = 0;
  let closeIdx = objIndex;
  for (let i = objIndex; i < tokens.length; i++) {
    const t = tokens[i].type;
    if (t === '{' || t === '[') depth++;
    else if (t === '}' || t === ']') { depth--; if (depth === 0) { closeIdx = i; break; } }
  }
  const entries = [];
  let i = objIndex + 1;
  while (i < closeIdx) {
    if (tokens[i].type === ',') { i++; continue; }
    if (tokens[i].type !== 'string') { i++; continue; }
    const keyTok = tokens[i];
    let colonIdx = i + 1;
    while (colonIdx < closeIdx && tokens[colonIdx].type !== ':') colonIdx++;
    const valStartIdx = colonIdx + 1;
    let endIdx = valStartIdx;
    let d = 0;
    while (endIdx < closeIdx) {
      const tt = tokens[endIdx].type;
      if (tt === '{' || tt === '[') d++;
      else if (tt === '}' || tt === ']') { if (d === 0) break; d--; }
      if (d === 0 && tt === ',') break;
      endIdx++;
    }
    const valEnd = endIdx > valStartIdx ? tokens[endIdx - 1].end : tokens[valStartIdx].start;
    // 检查值之后是否有逗号（注意注释已被跳过，tokens[endIdx] 若是 ',' 则是精确逗号位置）
    const nextTok = tokens[endIdx];
    const hasCommaAfter = nextTok && nextTok.type === ',';
    entries.push({
      key: keyTok.value,
      keyStart: keyTok.start,
      keyEnd: keyTok.end,
      valueStart: tokens[valStartIdx].start,
      valueEnd: valEnd,
      colonEnd: tokens[colonIdx].end,
      commaStart: hasCommaAfter ? nextTok.start : null,
      commaEnd: hasCommaAfter ? nextTok.end : null,
    });
    i = endIdx;
    if (i === closeIdx) break;
    i++;
  }
  return { openBrace: tokens[objIndex].start, closeBrace: tokens[closeIdx].start, closeTokenEnd: tokens[closeIdx].end, entries };
}

function findChildObjectIndex(tokens, startIdx, valueStart, valueEnd) {
  for (let i = startIdx; i < tokens.length; i++) {
    if (tokens[i].start >= valueEnd) break;
    if (tokens[i].start === valueStart) return i;
  }
  for (let i = startIdx; i < tokens.length; i++) {
    if (tokens[i].start >= valueStart && tokens[i].start < valueEnd && tokens[i].type === '{') return i;
  }
  return -1;
}

function commaEnd(entry) {
  return entry.commaEnd !== null ? entry.commaEnd : entry.valueEnd;
}

export function patchJsoncKey(rawText, pathSegments, valueJson, { remove = false } = {}) {
  const raw = String(rawText || '').trim() ? rawText : '{}\n';
  const tokens = tokenizeJsonc(raw);
  if (!tokens.length || tokens[0].type !== '{') throw new Error('top-level JSON/JSONC object expected');
  let curIdx = 0;
  const trail = [];
  for (let depth = 0; depth < pathSegments.length; depth++) {
    const seg = pathSegments[depth];
    const info = inspectObjectAt(tokens, curIdx);
    const found = info.entries.find((e) => e.key === seg);
    if (!found) {
      const buildRemaining = (idx) => {
        if (idx === pathSegments.length - 1) return `${JSON.stringify(pathSegments[idx])}: ${valueJson === undefined ? 'null' : valueJson}`;
        return `${JSON.stringify(pathSegments[idx])}: { ${buildRemaining(idx + 1)} }`;
      };
      const frag = buildRemaining(depth);
      if (info.entries.length === 0) {
        return raw.slice(0, info.openBrace + 1) + `${frag}` + raw.slice(info.closeBrace);
      }
      const lastEntry = info.entries[info.entries.length - 1];
      const commaPos = lastEntry.commaStart !== null ? lastEntry.commaStart : null;
      const hasTrailingComma = commaPos !== null && raw.slice(lastEntry.valueEnd, commaPos).trim() === '';
      const commaAfterValEnd = hasTrailingComma ? commaEnd(lastEntry) : lastEntry.valueEnd;
      const nl = raw.indexOf('\n', lastEntry.valueEnd);
      if (nl >= 0 && (commaPos === null || commaPos < nl)) {
        // 在最后一条 entry 所在行的换行之后插入新键（行尾注释留在上一行）
        const afterVal = raw.slice(lastEntry.valueEnd, nl + 1);
        const insertAt = nl + 1;
        return raw.slice(0, lastEntry.valueEnd) + (hasTrailingComma ? '' : ',') + afterVal + `  ${frag}\n` + raw.slice(insertAt);
      }
      // 单行 JSON 或无换行：直接在最后一个值后插入 ", 新键"
      return raw.slice(0, lastEntry.valueEnd) + `, ${frag}` + raw.slice(commaAfterValEnd);
    }
    if (depth === pathSegments.length - 1) {
      // 叶子键已存在
      if (remove) {
        let start = found.keyStart;
        let end = found.valueEnd;
        if (found.commaStart !== null) { end = found.commaEnd; }
        else {
          // 找前一个逗号删掉
          const prevIdx = info.entries.findIndex((e) => e.key === found.key);
          if (prevIdx > 0) start = info.entries[prevIdx - 1].valueEnd > 0 ? info.entries[prevIdx - 1].valueEnd : start;
          // 退回到前一个 entry 后的逗号位置
          for (let k = 0; k < tokens.length; k++) {
            if (tokens[k].type === ',' && tokens[k].start > (prevIdx > 0 ? info.entries[prevIdx - 1].valueEnd : info.openBrace) && tokens[k].start < found.keyStart) {
              start = tokens[k].start;
            }
          }
        }
        return raw.slice(0, start) + raw.slice(end);
      }
      return raw.slice(0, found.valueStart) + valueJson + raw.slice(found.valueEnd);
    }
    // 中间层：若存在但值不是对象，报错提示用户（不覆盖用户其它类型的配置）
    const childObjIdx = findChildObjectIndex(tokens, curIdx, found.valueStart, found.valueEnd);
    if (childObjIdx < 0 || tokens[childObjIdx].type !== '{') {
      throw new Error(`配置项 ${pathSegments.slice(0, depth + 1).join('.')} 不是对象，已停止写入以保护原配置`);
    }
    trail.push(found);
    curIdx = childObjIdx;
  }
  return raw;
}

export function upsertJsonConfig(filePath, pathSegments, valueObj, { remove = false, dryRun = false, mode = 0o600 } = {}) {
  const exists = fs.existsSync(filePath);
  const raw = exists ? fs.readFileSync(filePath, 'utf8') : '{}\n';
  let next;
  try {
    // 严格 JSON 直接走 AST 合并（更快且保证转义一致）；含注释或尾逗号 JSONC 走无损 patch
    JSON.parse(raw);
    const obj = JSON.parse(raw);
    let cur = obj;
    for (let i = 0; i < pathSegments.length - 1; i++) {
      const k = pathSegments[i];
      if (cur[k] === undefined || cur[k] === null) cur[k] = {};
      else if (typeof cur[k] !== 'object' || Array.isArray(cur[k])) throw new Error(`配置项 ${pathSegments.slice(0, i + 1).join('.')} 不是对象，已停止写入`);
      cur = cur[k];
    }
    const leaf = pathSegments[pathSegments.length - 1];
    if (remove) delete cur[leaf];
    else cur[leaf] = JSON.parse(valueObj);
    next = JSON.stringify(obj, null, 2) + '\n';
  } catch (e) {
    if (e && e.code === 'ERR_INVALID_ARG_TYPE') throw e;
    // 如果是我们主动抛出的「不是对象」保护错误，直接抛出
    if (e && /不是对象/.test(String(e.message))) throw e;
    next = patchJsoncKey(raw, pathSegments, remove ? undefined : valueObj, { remove });
  }
  const changed = !exists || raw !== next;
  let bak = null;
  if (changed && !dryRun) {
    if (exists) bak = backupFile(filePath);
    writeFileAtomic(filePath, next, mode);
  }
  return { filePath, changed, backup: bak, dryRun, existed: exists };
}

// ---------------------------------------------------------------------------
// TOML 段落 upsert（Codex config.toml）：只改指定 [section] 块内的指定 key 行
// ---------------------------------------------------------------------------
function tomlVal(v) {
  if (Array.isArray(v)) return `[${v.map(tomlVal).join(', ')}]`;
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  return JSON.stringify(String(v));
}

export function upsertTomlSection(text, sectionHeader, entries, { remove = false } = {}) {
  const src = String(text || '').replace(/\r\n/g, '\n');
  const lines = src.length ? src.split('\n') : [];
  const headerRe = new RegExp('^\\s*' + sectionHeader.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*(?:#.*)?$');
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (headerRe.test(l)) { start = i; continue; }
    if (start >= 0 && i > start && /^\s*\[/.test(l)) { end = i; break; }
  }
  if (remove) {
    if (start < 0) return src;
    while (end < lines.length && lines[end].trim() === '') end++;
    lines.splice(start, end - start);
    return lines.join('\n');
  }
  const wanted = Object.entries(entries).map(([k, v]) => `${k} = ${tomlVal(v)}`);
  if (start < 0) {
    const prefix = src && !src.endsWith('\n') ? '\n' : '';
    const sep = src.trim() ? '\n' : '';
    return src + prefix + sep + sectionHeader + '\n' + wanted.join('\n') + '\n';
  }
  const block = lines.slice(start + 1, end);
  const remaining = new Map(wanted.map((line) => [line.split(' = ')[0], line]));
  const nextBlock = [];
  for (const l of block) {
    const m = l.match(/^(\s*)([A-Za-z0-9_-]+)\s*=/);
    if (m && remaining.has(m[2])) {
      nextBlock.push(`${m[1]}${remaining.get(m[2])}`);
      remaining.delete(m[2]);
    } else {
      nextBlock.push(l);
    }
  }
  while (nextBlock.length && nextBlock[nextBlock.length - 1].trim() === '') nextBlock.pop();
  nextBlock.push(...remaining.values(), '');
  lines.splice(start + 1, end - (start + 1), ...nextBlock);
  return lines.join('\n');
}

export function upsertTomlFile(filePath, sectionHeader, entries, { remove = false, dryRun = false } = {}) {
  const exists = fs.existsSync(filePath);
  const raw = exists ? fs.readFileSync(filePath, 'utf8') : '';
  const next = upsertTomlSection(raw, sectionHeader, entries, { remove });
  const changed = raw !== next;
  let bak = null;
  if (changed && !dryRun) {
    if (exists) bak = backupFile(filePath);
    writeFileAtomic(filePath, next, 0o600);
  }
  return { filePath, changed, backup: bak, dryRun, existed: exists };
}
