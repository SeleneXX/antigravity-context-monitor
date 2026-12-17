import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { APP_DATA_DIR } from './constants.mjs';
import { classifyCacheHit } from './models.mjs';

const HAS_ZSTD = typeof zlib.zstdDecompressSync === 'function';
const ZSTD_MAGIC_LE = 0xfd2fb528;
const ZSTD_SKIPPABLE_MIN = 0x184d2a50;
const ZSTD_SKIPPABLE_MAX = 0x184d2a5f;
const MAX_RECURSION_DEPTH = 4;
const MAX_FILE_CACHE = 200;
const MAX_DIR_CACHE = 200;
const NEGATIVE_DIR_TTL_MS = 10_000;

const sessionFileCache = new Map();
const sessionDirCache = new Map();
let metaScanCache = null; // { tasksRoot, scannedAt, metas: [] }
const META_SCAN_TTL_MS = 2500;

export function clearDshWorkerCache() {
  sessionFileCache.clear();
  sessionDirCache.clear();
  metaScanCache = null;
}

function isPidDefinitelyDead(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return false;
  } catch (err) {
    // 仅在 ESRCH 时确认进程已不存在；EPERM 表示进程仍存活但无跨权限信号访问权
    return err?.code === 'ESRCH';
  }
}

function listAllTaskMetas(tasksRoot, force = false) {
  const now = Date.now();
  if (!force && metaScanCache && metaScanCache.tasksRoot === tasksRoot && now - metaScanCache.scannedAt < META_SCAN_TTL_MS) {
    return metaScanCache.metas;
  }
  const metas = [];
  try {
    for (const entry of fs.readdirSync(tasksRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const metaPath = path.join(tasksRoot, entry.name, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (meta && meta.taskId) metas.push(meta);
      } catch {}
    }
  } catch {}
  metaScanCache = { tasksRoot, scannedAt: now, metas };
  return metas;
}

function resolveDshTasksRoot() {
  const candidates = [
    path.join(APP_DATA_DIR, 'plugin_data', 'dsh-workers', 'tasks'),
    path.join(APP_DATA_DIR, 'plugin-data', 'dsh-workers', 'tasks'),
  ];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
    } catch {}
  }
  return null;
}

function encodeDshProjectKey(cwd) {
  if (!cwd) return '--root--';
  let readable = '';
  let sepRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!sepRun) readable += '-';
      sepRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      sepRun = false;
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0');
      sepRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

function encodeDshSessionSegment(segment) {
  if (!segment) return '~0000';
  if (segment === '.' || segment === '..') {
    return segment
      .split('')
      .map((ch) => '~' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'))
      .join('');
  }
  let out = '';
  for (let i = 0; i < segment.length; i++) {
    const code = segment.charCodeAt(i);
    const ch = String.fromCharCode(code);
    out += ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)
      ? ch
      : '~' + code.toString(16).toUpperCase().padStart(4, '0');
  }
  return out;
}

function tryStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function resolveSessionLogFile(wsDir, sessionId) {
  const encoded = encodeDshSessionSegment(sessionId);
  const segs = encoded === sessionId ? [encoded] : [encoded, sessionId];
  for (const seg of segs) {
    const v4 = path.join(wsDir, seg, 'session.v4.jsonl.zstd');
    if (tryStat(v4)?.isFile()) return v4;
    const v3 = path.join(wsDir, seg, 'session.v3.jsonl.zstd');
    if (tryStat(v3)?.isFile()) return v3;
  }
  return null;
}

function findWorkspaceSessionDir(cwd, sessionId) {
  const now = Date.now();
  const cached = sessionDirCache.get(sessionId);
  if (cached) {
    sessionDirCache.delete(sessionId);
    sessionDirCache.set(sessionId, cached);
    if (cached.dir) {
      if (resolveSessionLogFile(cached.dir, sessionId)) return cached.dir;
      sessionDirCache.delete(sessionId);
    } else if (now - cached.checkedAt < NEGATIVE_DIR_TTL_MS) {
      return null;
    }
  }

  const dshHome = (process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh');
  const sessionsRoot = path.join(dshHome, 'sessions');
  if (!tryStat(sessionsRoot)?.isDirectory()) {
    rememberDir(sessionId, null, now);
    return null;
  }

  if (cwd) {
    const directDir = path.join(sessionsRoot, encodeDshProjectKey(cwd));
    if (resolveSessionLogFile(directDir, sessionId)) {
      rememberDir(sessionId, directDir, now);
      return directDir;
    }
  }

  try {
    for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(sessionsRoot, entry.name);
      if (resolveSessionLogFile(candidate, sessionId)) {
        rememberDir(sessionId, candidate, now);
        return candidate;
      }
    }
  } catch {}

  rememberDir(sessionId, null, now);
  return null;
}

function rememberDir(sessionId, dir, checkedAt) {
  sessionDirCache.delete(sessionId);
  while (sessionDirCache.size >= MAX_DIR_CACHE) {
    const oldest = sessionDirCache.keys().next().value;
    if (!oldest) break;
    sessionDirCache.delete(oldest);
  }
  sessionDirCache.set(sessionId, { dir, checkedAt });
}

function scanZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, nextOffset: start, corrupt: false };
    const magic = buffer.readUInt32LE(offset);
    if (magic >= ZSTD_SKIPPABLE_MIN && magic <= ZSTD_SKIPPABLE_MAX) {
      if (buffer.length - offset < 8) return { frames, nextOffset: start, corrupt: false };
      const skipSize = buffer.readUInt32LE(offset + 4);
      const end = offset + 8 + skipSize;
      if (end > buffer.length) return { frames, nextOffset: start, corrupt: false };
      frames.push({ start, end, skippable: true });
      offset = end;
      continue;
    }
    if (magic !== ZSTD_MAGIC_LE) return { frames, nextOffset: start, corrupt: true };
    offset += 4;
    if (offset >= buffer.length) return { frames, nextOffset: start, corrupt: false };
    const desc = buffer.readUInt8(offset++);
    if ((desc & 0x18) !== 0) return { frames, nextOffset: start, corrupt: true };
    const fcsFlag = desc >>> 6;
    const singleSeg = (desc & 0x20) !== 0;
    const checksum = (desc & 0x04) !== 0;
    const dictFlag = desc & 0x03;
    const dictBytes = dictFlag === 3 ? 4 : dictFlag;
    const fcsBytes = fcsFlag === 0 ? (singleSeg ? 1 : 0) : 1 << fcsFlag;
    const remHdr = (singleSeg ? 0 : 1) + dictBytes + fcsBytes;
    if (buffer.length - offset < remHdr) return { frames, nextOffset: start, corrupt: false };
    offset += remHdr;

    for (;;) {
      if (buffer.length - offset < 3) return { frames, nextOffset: start, corrupt: false };
      const bh = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (bh & 1) !== 0;
      const blockType = (bh >>> 1) & 3;
      const blockSize = bh >>> 3;
      if (blockType === 3) return { frames, nextOffset: start, corrupt: true };
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, nextOffset: start, corrupt: false };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, nextOffset: start, corrupt: false };
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return { frames, nextOffset: offset, corrupt: false };
}

function readSliceSafe(filePath, offset, length) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      const n = fs.readSync(fd, buf, total, length - total, offset + total);
      if (n <= 0) break;
      total += n;
    }
    return total === length ? buf : buf.subarray(0, total);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function firstTokenTime(stream) {
  if (!Array.isArray(stream)) return undefined;
  for (const item of stream) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'chunk') {
      const c = item.chunk;
      if (!c || typeof item.time !== 'number') continue;
      if ((c.type === 'text-delta' || c.type === 'reasoning-delta') && typeof c.text === 'string' && c.text !== '') {
        return item.time;
      }
      if (c.type === 'tool-call-delta' && ((typeof c.argumentsDelta === 'string' && c.argumentsDelta !== '') || c.name !== undefined)) {
        return item.time;
      }
    } else if (
      (item.type === 'text-chunks' || item.type === 'reasoning-chunks' || item.type === 'tool-call-chunks') &&
      typeof item.time0 === 'number'
    ) {
      if (item.type === 'tool-call-chunks' && item.name !== undefined) return item.time0;
      const frags = item.type === 'tool-call-chunks' ? item.args : item.texts;
      if (!Array.isArray(frags)) continue;
      const dt = Array.isArray(item.dt) ? item.dt : [];
      let t = item.time0;
      for (let i = 0; i < frags.length; i++) {
        if (i > 0 && typeof dt[i - 1] === 'number') t += dt[i - 1];
        if (typeof frags[i] === 'string' && frags[i] !== '') return t;
      }
    }
  }
  return undefined;
}

function foldEventsIntoState(buf, frames, st) {
  for (const fr of frames) {
    if (fr.skippable) continue;
    let text;
    try {
      text = zlib.zstdDecompressSync(buf.subarray(fr.start, fr.end)).toString('utf8');
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let evt;
      try {
        evt = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const type = String(evt.type || '');
      const data = evt.data && typeof evt.data === 'object' ? evt.data : {};
      const ts = typeof evt.time === 'number' ? evt.time : undefined;

      if (type === 'request/context') {
        if (typeof data.contextWindow === 'number' && data.contextWindow > 0) {
          st.contextWindow = data.contextWindow;
        }
      } else if (type === 'turn/start') {
        st.turnsCount += 1;
        if (typeof data.turn === 'number' && data.turn > 0) st.currentTurn = data.turn;
      } else if (type === 'step/start' || type === 'step/end') {
        if (typeof data.turn === 'number' && data.turn > 0) st.currentTurn = data.turn;
        if (typeof data.step === 'number' && data.step > 0) {
          st.currentStep = data.step;
          st.seenSteps.add(`${st.currentTurn || st.turnsCount || 1}:${data.step}`);
          if (type === 'step/start') {
            st.lastActivity = `第 ${st.currentTurn || 1} 轮 · 第 ${data.step} 步推理中…`;
          }
        }
      } else if (type === 'tool/call') {
        const toolName = String(data.tool || data.name || 'tool');
        st.lastActivity = `调用 ${toolName}`;
      } else if (type === 'assistant/message') {
        const u = data.usage && typeof data.usage === 'object' ? data.usage : null;
        if (u) {
          const inp = Number(u.inputTokens || 0);
          const out = Number(u.outputTokens || 0);
          const reas = Number(u.reasoningTokens || 0);
          const cr = Number(u.cacheReadTokens || 0);
          const cw = Number(u.cacheWriteTokens || 0);
          const tot = u.totalTokens != null ? Number(u.totalTokens) : inp + out + cr + cw;

          st.inputTokens += inp;
          st.outputTokens += out;
          st.reasoningTokens += reas;
          st.cacheReadTokens += cr;
          st.cacheWriteTokens += cw;
          st.totalTokens += tot;

          const stepCtx = inp + cr + cw;
          if (stepCtx > 0) st.lastContextUsed = stepCtx;

          const ft = firstTokenTime(data.stream);
          if (ft !== undefined && ts !== undefined && ts > ft && ts - ft <= 600_000 && out > 0) {
            st.outputTokensTimed += out;
            st.streamDurationMs += ts - ft;
          }
        }
      } else if (type === 'subagent/catalog') {
        if (typeof data.childId === 'string' && data.childId && !st.childIds.includes(data.childId)) {
          st.childIds.push(data.childId);
        }
      } else if (type === 'team/task') {
        const t = data.task && typeof data.task === 'object' ? data.task : null;
        if (t && typeof t.id === 'string') {
          const prev = st.teamTasks.get(t.id);
          const rev = typeof t.revision === 'number' ? t.revision : 0;
          if (!prev || rev >= prev.revision) {
            st.teamTasks.set(t.id, { status: String(t.status || 'pending'), revision: rev });
          }
        }
      }
    }
  }
}

function parseSessionFileIncremental(filePath, force = false) {
  if (!HAS_ZSTD) return null;
  const st = tryStat(filePath);
  if (!st || !st.isFile() || st.size === 0) return null;

  const cached = !force ? sessionFileCache.get(filePath) : null;
  if (cached) {
    sessionFileCache.delete(filePath);
    sessionFileCache.set(filePath, cached);
    if (cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached;
    if (cached.corruptAtSize !== undefined && st.size === cached.corruptAtSize) {
      cached.mtimeMs = st.mtimeMs;
      return cached;
    }
    if (st.size >= cached.parsedBytes && cached.headHex) {
      const head = readSliceSafe(filePath, 0, Math.min(32, st.size));
      if (head && head.toString('hex') === cached.headHex) {
        const deltaLen = st.size - cached.parsedBytes;
        if (deltaLen === 0) {
          cached.mtimeMs = st.mtimeMs;
          cached.size = st.size;
          return cached;
        }
        const deltaBuf = readSliceSafe(filePath, cached.parsedBytes, deltaLen);
        if (deltaBuf) {
          const scan = scanZstdFrames(deltaBuf);
          if (!scan.corrupt) {
            foldEventsIntoState(deltaBuf, scan.frames, cached);
            cached.parsedBytes += scan.nextOffset;
            cached.mtimeMs = st.mtimeMs;
            cached.size = st.size;
            cached.corruptAtSize = undefined;
            return cached;
          }
        }
      }
    }
  }

  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch {
    return null;
  }
  const scan = scanZstdFrames(buf);
  if (scan.frames.length === 0) return null;

  const fresh = {
    mtimeMs: st.mtimeMs,
    size: st.size,
    parsedBytes: scan.nextOffset,
    headHex: buf.subarray(0, Math.min(32, buf.length)).toString('hex'),
    corruptAtSize: scan.corrupt ? st.size : undefined,
    turnsCount: 0,
    currentTurn: 0,
    currentStep: 0,
    seenSteps: new Set(),
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    outputTokensTimed: 0,
    streamDurationMs: 0,
    contextWindow: undefined,
    lastContextUsed: undefined,
    lastActivity: '',
    childIds: [],
    teamTasks: new Map(),
  };
  foldEventsIntoState(buf, scan.frames, fresh);

  sessionFileCache.delete(filePath);
  while (sessionFileCache.size >= MAX_FILE_CACHE) {
    const oldest = sessionFileCache.keys().next().value;
    if (!oldest) break;
    sessionFileCache.delete(oldest);
  }
  sessionFileCache.set(filePath, fresh);
  return fresh;
}

/**
 * 聚合整个 dsh -p 会话（Lead + 全部内部 subagents/teams 队友）的总体进度与指标（单一整体视图，不拆分内部节点）
 */
function aggregateDshSession(cwd, rootSessionId, force = false) {
  if (!HAS_ZSTD || !rootSessionId) return null;
  const wsDir = findWorkspaceSessionDir(cwd, rootSessionId);
  if (!wsDir) return null;

  const visited = new Set();
  const teamTasks = new Map();
  let rootState = null;
  let agentsCount = 0;
  let totalStepsAllAgents = 0;
  let sumInput = 0;
  let sumOutput = 0;
  let sumReasoning = 0;
  let sumCacheRead = 0;
  let sumCacheWrite = 0;
  let sumTotal = 0;
  let sumOutTimed = 0;
  let sumStreamMs = 0;

  const walk = (sid, depth) => {
    if (depth > MAX_RECURSION_DEPTH || visited.has(sid)) return;
    visited.add(sid);
    const logFile = resolveSessionLogFile(wsDir, sid);
    if (!logFile) return;
    const st = parseSessionFileIncremental(logFile, force);
    if (!st) return;

    if (depth === 0) rootState = st;
    agentsCount += 1;
    totalStepsAllAgents += Math.max(st.seenSteps.size, st.currentStep);
    sumInput += st.inputTokens;
    sumOutput += st.outputTokens;
    sumReasoning += st.reasoningTokens;
    sumCacheRead += st.cacheReadTokens;
    sumCacheWrite += st.cacheWriteTokens;
    sumTotal += st.totalTokens;
    sumOutTimed += st.outputTokensTimed;
    sumStreamMs += st.streamDurationMs;

    for (const [tid, t] of st.teamTasks.entries()) {
      const prev = teamTasks.get(tid);
      if (!prev || t.revision >= prev.revision) teamTasks.set(tid, t);
    }

    for (const childId of st.childIds) {
      walk(childId, depth + 1);
    }
  };

  walk(rootSessionId, 0);
  if (!rootState) return null;

  const cacheDenom = sumInput + sumCacheRead + sumCacheWrite;
  const cacheHitRate = cacheDenom > 0 ? Math.min(100, Math.round((sumCacheRead / cacheDenom) * 1000) / 10) : 0;
  const tps = sumStreamMs >= 50 ? Math.round((sumOutTimed * 1000) / sumStreamMs) : 0;
  const ctxUsed = rootState.lastContextUsed || 0;
  const ctxWin = rootState.contextWindow || 0;
  let ctxPct;
  if (ctxWin > 0 && ctxUsed > 0) {
    const rawPct = Math.min(100, (ctxUsed / ctxWin) * 100);
    ctxPct = rawPct < 10 ? Math.round(rawPct * 10) / 10 : Math.round(rawPct);
  }
  const visibleBoard = Array.from(teamTasks.values()).filter((t) => t.status !== 'deleted');
  const teamDone = visibleBoard.filter((t) => t.status === 'completed').length;

  return {
    turns: Math.max(rootState.turnsCount, rootState.currentTurn),
    steps: totalStepsAllAgents,
    agentsCount,
    inputTokens: sumInput,
    outputTokens: sumOutput,
    reasoningTokens: sumReasoning,
    cacheReadTokens: sumCacheRead,
    cacheWriteTokens: sumCacheWrite,
    totalTokens: sumTotal,
    cacheHitRate,
    tps,
    contextUsedTokens: ctxUsed,
    contextWindow: ctxWin,
    contextPct: ctxPct,
    teamTasksCount: visibleBoard.length,
    teamCompletedCount: teamDone,
    lastActivity: rootState.lastActivity || '',
  };
}

function formatDshModelLabel(modelId, effort) {
  const raw = String(modelId || 'deepseek-flash').trim();
  let nice = raw;
  if (raw.toLowerCase() === 'deepseek-flash') nice = 'DeepSeek Flash';
  else if (raw.toLowerCase() === 'deepseek-chat') nice = 'DeepSeek Chat';
  else if (raw.toLowerCase() === 'deepseek-reasoner') nice = 'DeepSeek Reasoner';
  return effort && effort !== 'off' ? `${nice} (${effort})` : nice;
}

function mapDshStatus(meta) {
  const s = String(meta?.status || 'running');
  if (s === 'running') {
    const lastTs = Number(meta?.updatedAt || meta?.runStartedAt || meta?.startedAt || 0);
    if (meta?.pid && lastTs > 0 && Date.now() - lastTs > 15_000 && isPidDefinitelyDead(meta.pid)) {
      return { status: 'STOPPED', statusDetail: '进程已退出' };
    }
    const act = String(meta.lastActivity || '执行中').replace(/\s+/g, ' ').trim();
    return {
      status: 'RUNNING',
      statusDetail: act.length > 26 ? `${act.slice(0, 26)}…` : act,
    };
  }
  if (s === 'completed') {
    return { status: 'DONE', statusDetail: '已完成' };
  }
  if (s === 'timed_out') {
    return { status: 'STOPPED', statusDetail: '执行超时' };
  }
  if (s === 'cancelled') {
    return { status: 'STOPPED', statusDetail: '已终止' };
  }
  return { status: 'STOPPED', statusDetail: '执行失败' };
}

function compactText(str, maxLen) {
  const s = String(str || '').replace(/\s+/g, ' ').trim();
  return s.length <= maxLen ? s : `${s.slice(0, maxLen)}…`;
}

/**
 * 读取当前主会话及其下属 AGY Subagents 唤起的全部 DSH Worker（dsh-workers 未安装或无调用时静默返回 []，零报错、零开销）。
 * 不拆分 DSH 内部 subagents/teams，每个 dsh -p 会话聚合为单一完整卡片展示全量进度与指标，并保留发起它的父 Subagent 归属信息。
 */
export function readDshWorkersForConversation(
  parentIndex,
  { force = false, mainConvId = '', subagentSources = [] } = {},
) {
  try {
    const tasksRoot = resolveDshTasksRoot();
    if (!tasksRoot) {
      return [];
    }

    // 1) 汇总来自 Subagents（最高优先级）、主会话 transcript（次优先级）与 meta.json conversationId（兜底）的 task 线索
    const hintsByTaskId = new Map();
    const upsertHint = (taskId, hint) => {
      if (!taskId) return;
      const prev = hintsByTaskId.get(taskId);
      if (!prev) {
        hintsByTaskId.set(taskId, { taskId, ...hint });
        return;
      }
      // 优先保留由具体 AGY Subagent 发起的归属，避免主会话后续 dsh_status 误抢归属
      if ((hint.priority || 0) > (prev.priority || 0)) {
        hintsByTaskId.set(taskId, {
          ...prev,
          ...hint,
          spawnStepIndex: prev.spawnStepIndex || hint.spawnStepIndex || 0,
          spawnTimeMs: prev.spawnTimeMs || hint.spawnTimeMs || 0,
        });
      } else if (!prev.ownerSubagentId && hint.ownerSubagentId) {
        prev.ownerSubagentId = hint.ownerSubagentId;
        prev.ownerSubagentRole = hint.ownerSubagentRole || prev.ownerSubagentRole || '';
      }
    };

    const subRoleById = new Map();
    if (Array.isArray(subagentSources)) {
      for (const src of subagentSources) {
        if (!src?.subId) continue;
        subRoleById.set(src.subId, src.role || 'Subagent Worker');
        if (src.dshWorkers instanceof Map) {
          for (const [taskId, h] of src.dshWorkers.entries()) {
            upsertHint(taskId, {
              spawnStepIndex: h?.spawnStepIndex || src.spawnStepIndex || 0,
              spawnTimeMs: h?.spawnTimeMs || 0,
              ownerSubagentId: src.subId,
              ownerSubagentRole: src.role || 'Subagent Worker',
              priority: 3,
            });
          }
        }
      }
    }

    if (parentIndex?.dshWorkers instanceof Map) {
      for (const [taskId, h] of parentIndex.dshWorkers.entries()) {
        upsertHint(taskId, {
          spawnStepIndex: h?.spawnStepIndex || 0,
          spawnTimeMs: h?.spawnTimeMs || 0,
          ownerSubagentId: '',
          ownerSubagentRole: '',
          priority: 2,
        });
      }
    }

    // 兜底：通过 dsh-workers 持久化的 meta.json conversationId 反查漏掉的任务（如长日志截断或子代理传入自身 convId）
    if (mainConvId || subRoleById.size > 0) {
      const allMetas = listAllTaskMetas(tasksRoot, force);
      for (const meta of allMetas) {
        const cid = meta?.conversationId || '';
        if (!cid) continue;
        if (subRoleById.has(cid)) {
          upsertHint(meta.taskId, {
            spawnStepIndex: 0,
            spawnTimeMs: meta.startedAt || 0,
            ownerSubagentId: cid,
            ownerSubagentRole: subRoleById.get(cid) || 'Subagent Worker',
            priority: 2.5,
          });
        } else if (mainConvId && cid === mainConvId && !hintsByTaskId.has(meta.taskId)) {
          upsertHint(meta.taskId, {
            spawnStepIndex: 0,
            spawnTimeMs: meta.startedAt || 0,
            ownerSubagentId: '',
            ownerSubagentRole: '',
            priority: 1,
          });
        }
      }
    }

    if (hintsByTaskId.size === 0) {
      return [];
    }

    // 读取各 task_id 对应的 meta.json，并按 sessionId 去重合并（兼容旧版重复续跑记录，仅保留最新任务）
    const records = [];
    for (const [taskId, hint] of hintsByTaskId.entries()) {
      const metaPath = path.join(tasksRoot, taskId, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      let meta;
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      } catch {
        continue;
      }
      if (!meta || !meta.taskId) continue;
      records.push({
        meta,
        spawnStepIndex: hint.spawnStepIndex || 0,
        spawnTimeMs: hint.spawnTimeMs || meta.startedAt || 0,
        ownerSubagentId: hint.ownerSubagentId || '',
        ownerSubagentRole: hint.ownerSubagentRole || '',
      });
    }

    if (records.length === 0) return [];

    // 同 sessionId 去重：保留最新 updatedAt 的任务记录，继承最早的 spawnStepIndex 与父 Subagent 归属
    const dedupBySession = new Map();
    const standalone = [];
    for (const rec of records) {
      const sid = rec.meta.sessionId;
      if (!sid) {
        standalone.push(rec);
        continue;
      }
      const existing = dedupBySession.get(sid);
      if (!existing) {
        dedupBySession.set(sid, rec);
      } else {
        const curTs = rec.meta.updatedAt || rec.meta.endedAt || rec.meta.startedAt || 0;
        const exTs = existing.meta.updatedAt || existing.meta.endedAt || existing.meta.startedAt || 0;
        const earliestStep = Math.min(existing.spawnStepIndex || Infinity, rec.spawnStepIndex || Infinity);
        const winner = curTs >= exTs ? rec : existing;
        const loser = winner === rec ? existing : rec;
        winner.spawnStepIndex = Number.isFinite(earliestStep) ? earliestStep : winner.spawnStepIndex;
        if (!winner.ownerSubagentId && loser.ownerSubagentId) {
          winner.ownerSubagentId = loser.ownerSubagentId;
          winner.ownerSubagentRole = loser.ownerSubagentRole || '';
        }
        dedupBySession.set(sid, winner);
      }
    }

    const finalRecords = [...dedupBySession.values(), ...standalone];
    const items = [];

    for (const { meta, spawnStepIndex, spawnTimeMs, ownerSubagentId, ownerSubagentRole } of finalRecords) {
      // 运行中实时增量汇总整个 dsh -p 会话；已结束优先读 meta.json 固化快照，缺失时兜底读 zstd
      const shouldInspectLive = meta.status === 'running' || !meta.telemetry;
      const liveAgg =
        shouldInspectLive && meta.sessionId
          ? aggregateDshSession(meta.cwd, meta.sessionId, force)
          : null;

      // 从 meta.agentTree 汇总历史固化快照的全员输入/缓存/输出
      let snapInput = Number(meta.usage?.inputTokens || 0);
      let snapCacheRead = Number(meta.usage?.cacheReadTokens || 0);
      let snapCacheWrite = Number(meta.usage?.cacheWriteTokens || 0);
      let snapOutput = Number(meta.usage?.outputTokens || 0);
      let snapReasoning = Number(meta.usage?.reasoningTokens || 0);
      let snapTotal = Number(meta.usage?.totalTokens || 0);

      if (Array.isArray(meta.agentTree) && meta.agentTree.length > 0) {
        let aIn = 0;
        let aCr = 0;
        let aCw = 0;
        let aOut = 0;
        let aReas = 0;
        let aTot = 0;
        for (const n of meta.agentTree) {
          const u = n?.usage || {};
          aIn += Number(u.inputTokens || 0);
          aCr += Number(u.cacheReadTokens || 0);
          aCw += Number(u.cacheWriteTokens || 0);
          aOut += Number(u.outputTokens || 0);
          aReas += Number(u.reasoningTokens || 0);
          aTot += Number(u.totalTokens || 0);
        }
        if (aTot > 0) {
          snapInput = aIn;
          snapCacheRead = aCr;
          snapCacheWrite = aCw;
          snapOutput = aOut;
          snapReasoning = aReas;
          snapTotal = aTot;
        }
      }

      const tel = meta.telemetry || null;
      const steps = liveAgg?.steps ?? tel?.totalStepsAllAgents ?? meta.totalSteps ?? meta.step ?? 0;
      const turns = liveAgg?.turns ?? tel?.turns ?? meta.turn ?? 0;
      const sessionInputTokens = liveAgg?.inputTokens ?? snapInput;
      const sessionCacheTokens = liveAgg?.cacheReadTokens ?? snapCacheRead;
      const sessionOutputTokens = liveAgg?.outputTokens ?? snapOutput;
      const sessionThinkingTokens = liveAgg?.reasoningTokens ?? snapReasoning;
      const sessionResponseTokens = Math.max(0, sessionOutputTokens - sessionThinkingTokens);
      const sessionTotalTokens = liveAgg?.totalTokens ?? tel?.totalTokensAllAgents ?? snapTotal;

      const cacheDenom = sessionInputTokens + sessionCacheTokens + (liveAgg?.cacheWriteTokens ?? snapCacheWrite);
      const cacheHitRate =
        liveAgg?.cacheHitRate ??
        (typeof tel?.cacheHitPct === 'number'
          ? tel.cacheHitPct
          : cacheDenom > 0
            ? Math.min(100, Math.round((sessionCacheTokens / cacheDenom) * 1000) / 10)
            : 0);

      const totalPromptTokens =
        liveAgg?.contextUsedTokens ??
        tel?.contextUsedTokens ??
        (sessionInputTokens + sessionCacheTokens);
      const contextPct = liveAgg?.contextPct ?? tel?.contextPct;
      const tps = liveAgg?.tps ?? tel?.tokPerSec ?? 0;
      const agentsCount =
        liveAgg?.agentsCount ??
        tel?.totalAgentsCount ??
        (Array.isArray(meta.agentTree) && meta.agentTree.length > 0 ? meta.agentTree.length : 1);
      const teamTotal = liveAgg?.teamTasksCount ?? meta.teamTasksCount ?? 0;
      const teamDone = liveAgg?.teamCompletedCount ?? meta.teamCompletedCount ?? 0;

      const { status, statusDetail } = mapDshStatus(
        meta.status === 'running' && liveAgg?.lastActivity
          ? { ...meta, lastActivity: liveAgg.lastActivity }
          : meta,
      );
      const modelLabel = formatDshModelLabel(meta.model, meta.effort);
      const durationMs =
        meta.status === 'running'
          ? Math.max(meta.priorDurationMs || 0, (meta.priorDurationMs || 0) + Math.max(0, Date.now() - (meta.runStartedAt || meta.startedAt || Date.now())))
          : Number(meta.durationMs || 0);

      items.push({
        id: meta.taskId,
        dshSessionId: meta.sessionId || '',
        isDshWorker: true,
        parentSubagentId: ownerSubagentId || '',
        parentSubagentRole: ownerSubagentRole || '',
        dshMode: meta.mode || 'solo',
        dshEffort: meta.effort || 'max',
        dshPermission: meta.permission || 'danger-full-access',
        dshAgentsCount: agentsCount,
        dshRunCount: meta.runCount || 1,
        dshTeamProgress: teamTotal > 0 ? `${teamDone}/${teamTotal}` : '',
        dshContextPct: contextPct,
        dshDurationSec: Math.max(0, Math.round(durationMs / 1000)),
        dshLastActivity: compactText(meta.lastActivity || '', 80),
        role: meta.title || 'DSH Worker',
        typeName: meta.mode || 'dsh',
        model: meta.model || 'deepseek-flash',
        modelKey: 'dsh',
        modelBadge: `🐋 ${modelLabel}`,
        modelDesc: `${meta.provider || 'deepseek-official'} · ${meta.permission || 'danger-full-access'}`,
        rawModel: meta.model || 'deepseek-flash',
        resolvedModelName: modelLabel,
        isSwarm: false,
        swarmMemberName: '',
        workspaceMode: '',
        isWorkflow: false,
        workflowDescription: '',
        spawnStepIndex,
        spawnTimeMs: spawnTimeMs || meta.startedAt || 0,
        steps,
        turns,
        status,
        statusDetail,
        tokPerSec: tps,
        tps,
        medianTps: tps,
        recentTps: tps,
        peakTps: tps,
        sessionAvgTps: tps,
        e2eTps: 0,
        ttft: 0,
        recentTtft: 0,
        inputTokens: sessionInputTokens,
        cacheTokens: sessionCacheTokens,
        totalPromptTokens,
        outputTokens: sessionOutputTokens,
        thinkingTokens: sessionThinkingTokens,
        responseTokens: sessionResponseTokens,
        sessionThinkingTokens,
        sessionResponseTokens,
        totalTokens: sessionTotalTokens,
        cacheHitRate,
        cacheGrade: classifyCacheHit(cacheHitRate, sessionCacheTokens),
        sessionInputTokens,
        sessionCacheTokens,
        sessionTotalTokens,
        compactions: { count: 0, totalReclaimedTokens: 0, lastCompaction: null },
      });
    }

    return items;
  } catch {
    // 绝对兜底：未安装或文件异常时静默降级为空，绝不影响原生 Context Monitor
    return [];
  }
}
