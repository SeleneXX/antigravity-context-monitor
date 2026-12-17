import fs from 'fs';
import path from 'path';
import { BRAIN_DIR, DEFAULT_MAX_WINDOW } from './constants.mjs';
import { clearModelCache, classifyCacheHit, computeMedian, readConversationParentMeta } from './models.mjs';
import { parseTranscript, clearTranscriptCache } from './transcript.mjs';
import { getSubagentsForConversation, readSwarmContext, clearSubagentCache } from './subagents.mjs';
import {
  getGlobalLedger,
  saveLedgerSettings,
  getLedgerSettings,
  computeRoiSummary,
  clearLedgerMemoryCache,
} from './ledger.mjs';

let cachedConvs = null;
let lastConvsFetchTime = 0;

/**
 * 仅读取文件头 1KB 提取首行元信息，避免为排除子代理而把上百 MB 日志全量读入内存
 */
function readFirstJsonHeader(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(1024);
    const bytesRead = fs.readSync(fd, buf, 0, 1024, 0);
    if (bytesRead <= 0) return null;
    const head = buf.toString('utf8', 0, bytesRead);
    const nlIdx = head.indexOf('\n');
    const firstLine = (nlIdx >= 0 ? head.slice(0, nlIdx) : head).trim();
    if (!firstLine) return null;
    try {
      return JSON.parse(firstLine);
    } catch {
      // 用户首条消息超过 1KB 时首行会被截断，回退从头部字段直接提取 source / type
      const srcMatch = firstLine.match(/"source"\s*:\s*"([^"]+)"/);
      const typeMatch = firstLine.match(/"type"\s*:\s*"([^"]+)"/);
      if (srcMatch || typeMatch) {
        return {
          source: srcMatch ? srcMatch[1] : '',
          type: typeMatch ? typeMatch[1] : '',
        };
      }
      return null;
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function clearAllCaches() {
  cachedConvs = null;
  lastConvsFetchTime = 0;
  clearModelCache();
  clearTranscriptCache();
  clearSubagentCache();
  clearLedgerMemoryCache();
}

export { getGlobalLedger, saveLedgerSettings, getLedgerSettings, computeRoiSummary };

/**
 * 列出所有顶层主会话（排除子代理目录），按最后活跃时间降序排列
 */
export function getConversations({ force = false } = {}) {
  const now = Date.now();
  if (!force && cachedConvs && now - lastConvsFetchTime < 2500) {
    return cachedConvs;
  }
  if (!fs.existsSync(BRAIN_DIR)) return [];

  const entries = fs.readdirSync(BRAIN_DIR, { withFileTypes: true });
  const convs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const logPath = path.join(BRAIN_DIR, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(logPath)) continue;

    try {
      const firstObj = readFirstJsonHeader(logPath);
      if (!firstObj || firstObj.source === 'SYSTEM' || firstObj.type === 'SYSTEM_MESSAGE') {
        continue;
      }
      // run_workflow 派发的子代理首行为 USER_INPUT，需结合 SQLite trajectory_metadata_blob 排除
      const parentMeta = readConversationParentMeta(entry.name);
      if (parentMeta?.isChild) {
        continue;
      }
      const stat = fs.statSync(logPath);
      convs.push({
        id: entry.name,
        updatedAt: stat.mtimeMs,
        updatedAtIso: stat.mtime.toISOString(),
        size: stat.size,
        logPath,
      });
    } catch {}
  }

  convs.sort((a, b) => b.updatedAt - a.updatedAt);
  cachedConvs = convs;
  lastConvsFetchTime = now;
  return convs;
}

/**
 * 定位目标会话日志文件（优先直连指定 ID，未传时回退至最近活跃的主会话）
 */
export function resolveTargetConversation(requestedId = '', { force = false } = {}) {
  const cleanId = (requestedId || '').trim();
  if (cleanId) {
    const directLog = path.join(BRAIN_DIR, cleanId, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(directLog)) {
      try {
        const stat = fs.statSync(directLog);
        return {
          id: cleanId,
          updatedAt: stat.mtimeMs,
          updatedAtIso: stat.mtime.toISOString(),
          size: stat.size,
          logPath: directLog,
        };
      } catch {}
    }
  }

  const convs = getConversations({ force });
  if (cleanId) {
    const found = convs.find((c) => c.id === cleanId);
    if (found) return found;
  }
  return convs[0] || null;
}

/**
 * 获取完整会话上下文监控快照（主 Agent + 全量 Subagents 集群汇总）
 */
export function getSessionSnapshot({
  conversationId = '',
  maxWindowOverride = 0,
  force = false,
} = {}) {
  if (force) {
    clearAllCaches();
  }

  const target = resolveTargetConversation(conversationId, { force });
  if (!target) return null;

  const stats = parseTranscript(target.logPath, { maxWindowOverride, force });
  if (!stats) {
    const fallbackMax = maxWindowOverride || DEFAULT_MAX_WINDOW;
    return {
      conversationId: target.id,
      updatedAt: target.updatedAtIso || new Date().toISOString(),
      turns: 0,
      steps: 0,
      maxWindow: fallbackMax,
      totalPromptTokens: 0,
      cacheHitRate: 0,
      sessionCacheGrade: classifyCacheHit(0, 0),
      stepCacheGrade: classifyCacheHit(0, 0),
      contextPercent: 0,
      subagents: [],
      allAgentsSummary: {
        totalAgents: 1,
        subagentsCount: 0,
        combinedSteps: 0,
        combinedTotalPrompt: 0,
        combinedOutputTokens: 0,
        combinedThinkingTokens: 0,
        combinedResponseTokens: 0,
        combinedSessionTokens: 0,
        combinedCacheTokens: 0,
        combinedCacheHitRate: 0,
        combinedCacheGrade: classifyCacheHit(0, 0),
        combinedContextPercent: 0,
        combinedTokPerSec: 0,
        combinedTps: 0,
        combinedPeakTps: 0,
        combinedE2eTps: 0,
        combinedTtft: 0,
        combinedCompactions: 0,
        combinedReclaimedTokens: 0,
      },
    };
  }

  const activeMaxWindow = stats.maxWindow || DEFAULT_MAX_WINDOW;
  const subagents = getSubagentsForConversation(target.id, stats, {
    maxWindowOverride: maxWindowOverride || 0,
    force,
  });

  // 仅聚合主 Agent 与原生 AGY Subagents 的全局吞吐数据（严格排除 DSH Worker，避免外部 DeepSeek 消耗混入 AGY 汇总）
  const nativeSubagents = subagents.filter((sa) => !sa.isDshWorker);

  let combinedTotalPrompt = stats.totalPromptTokens || 0;
  let combinedOutputTokens = stats.outputTokens || 0;
  let combinedThinkingTokens = stats.sessionThinkingTokens || 0;
  let combinedResponseTokens = stats.sessionResponseTokens || 0;
  let combinedSteps = stats.steps || 0;
  let combinedSessionTokens = stats.sessionTotalTokens || 0;
  let combinedInputTotal = stats.sessionInputTokens || 0;
  let combinedCacheTotal = stats.sessionCacheTokens || 0;
  let combinedCompactions = stats.compactions?.count || 0;
  let combinedReclaimedTokens = stats.compactions?.totalReclaimedTokens || 0;

  const streamTpsSamples = [];
  const e2eTpsSamples = [];
  const ttftSamples = [];
  let combinedPeakTps = stats.peakTps || stats.tps || stats.tokPerSec || 0;
  if ((stats.tps || stats.tokPerSec || 0) > 0) streamTpsSamples.push(stats.tps || stats.tokPerSec);
  if ((stats.e2eTps || 0) > 0) e2eTpsSamples.push(stats.e2eTps);
  if ((stats.ttft || 0) > 0) ttftSamples.push(stats.ttft);

  for (const sa of nativeSubagents) {
    combinedTotalPrompt += sa.totalPromptTokens || 0;
    combinedOutputTokens += sa.outputTokens || 0;
    combinedThinkingTokens += sa.sessionThinkingTokens || 0;
    combinedResponseTokens += sa.sessionResponseTokens || 0;
    combinedSteps += sa.steps || 0;
    combinedSessionTokens += sa.sessionTotalTokens || 0;
    combinedInputTotal += sa.sessionInputTokens || 0;
    combinedCacheTotal += sa.sessionCacheTokens || 0;
    combinedCompactions += sa.compactions?.count || 0;
    combinedReclaimedTokens += sa.compactions?.totalReclaimedTokens || 0;

    const sTps = sa.tps || sa.tokPerSec || 0;
    if (sTps > 0) streamTpsSamples.push(sTps);
    const sPeak = sa.peakTps || sTps;
    if (sPeak > combinedPeakTps) combinedPeakTps = sPeak;
    if ((sa.e2eTps || 0) > 0) e2eTpsSamples.push(sa.e2eTps);
    if ((sa.ttft || 0) > 0) ttftSamples.push(sa.ttft);
  }

  const combinedAllPrompt = combinedInputTotal + combinedCacheTotal;
  const combinedCacheHitRate =
    combinedAllPrompt > 0
      ? Math.round((combinedCacheTotal / combinedAllPrompt) * 1000) / 10
      : stats.cacheHitRate;
  const combinedContextPercent =
    activeMaxWindow > 0 ? Math.round((combinedTotalPrompt / activeMaxWindow) * 1000) / 10 : 0;
  const medStream = computeMedian(streamTpsSamples);
  const medE2e = computeMedian(e2eTpsSamples);
  const medTtft = computeMedian(ttftSamples);
  const combinedTps = medStream !== null ? Math.round(medStream) : stats.tps || stats.tokPerSec || 0;
  const combinedE2eTps = medE2e !== null ? Math.round(medE2e) : stats.e2eTps || combinedTps;
  const combinedTtft =
    medTtft !== null
      ? (medTtft < 10 ? Number(medTtft.toFixed(2)) : Number(medTtft.toFixed(1)))
      : stats.ttft || 0;

  const allAgentsSummary = {
    totalAgents: 1 + nativeSubagents.length,
    subagentsCount: nativeSubagents.length,
    combinedSteps,
    combinedTotalPrompt,
    combinedOutputTokens,
    combinedThinkingTokens,
    combinedResponseTokens,
    combinedSessionTokens,
    combinedCacheTokens: combinedCacheTotal,
    combinedCacheHitRate,
    combinedCacheGrade: classifyCacheHit(combinedCacheHitRate, combinedCacheTotal),
    combinedContextPercent,
    combinedTokPerSec: combinedTps,
    combinedTps,
    combinedPeakTps: Math.round(combinedPeakTps),
    combinedE2eTps,
    combinedTtft,
    combinedCompactions,
    combinedReclaimedTokens,
  };

  const swarmCtx = readSwarmContext(target.id);
  const swarmWorkers = subagents.filter((sa) => sa.isSwarm);
  const swarmInfo =
    swarmCtx.totalWorkers > 0 || swarmWorkers.length > 0
      ? {
          title: swarmCtx.title || '',
          totalWorkers: swarmWorkers.length,
          running: swarmWorkers.filter((s) => s.status === 'RUNNING').length,
          waiting: swarmWorkers.filter((s) => s.status === 'WAITING').length,
          done: swarmWorkers.filter((s) => s.status === 'DONE').length,
          stopped: swarmWorkers.filter((s) => s.status === 'STOPPED').length,
        }
      : null;

  const workflowAgents = subagents.filter((sa) => sa.isWorkflow);
  const workflowInfo =
    workflowAgents.length > 0
      ? {
          totalAgents: workflowAgents.length,
          running: workflowAgents.filter((s) => s.status === 'RUNNING').length,
          done: workflowAgents.filter((s) => s.status === 'DONE').length,
          stopped: workflowAgents.filter((s) => s.status === 'STOPPED').length,
        }
      : null;

  const topLevelDshWorkers = subagents.filter((sa) => sa.isDshWorker);
  const nestedDshWorkers = nativeSubagents.flatMap((sa) =>
    Array.isArray(sa.childDshWorkers) ? sa.childDshWorkers : []
  );
  const allDshWorkers = [...topLevelDshWorkers, ...nestedDshWorkers];
  const dshWorkersInfo =
    allDshWorkers.length > 0
      ? {
          totalWorkers: allDshWorkers.length,
          topLevelWorkers: topLevelDshWorkers.length,
          nestedWorkers: nestedDshWorkers.length,
          running: allDshWorkers.filter((s) => s.status === 'RUNNING').length,
          done: allDshWorkers.filter((s) => s.status === 'DONE').length,
          stopped: allDshWorkers.filter((s) => s.status === 'STOPPED').length,
        }
      : null;

  // 移除内部私有索引字段后再序列化输出
  const { _parentIndex, _lifecycle, _latestPlannerModelId, _logMtimeMs, ...publicStats } = stats;

  return {
    conversationId: target.id,
    updatedAt: target.updatedAtIso,
    ...publicStats,
    maxWindow: activeMaxWindow,
    subagents,
    swarmInfo,
    workflowInfo,
    dshWorkersInfo,
    allAgentsSummary,
  };
}
