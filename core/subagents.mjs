import fs from 'fs';
import path from 'path';
import { BRAIN_DIR, DEFAULT_MAX_WINDOW } from './constants.mjs';
import {
  detectConversationModel,
  formatSubagentModelInfo,
  normalizeCanonicalModel,
  readConversationDbModel,
  readConversationDbLatestStep,
  readWorkflowSubagentsFromDb,
  classifyCacheHit,
} from './models.mjs';
import { parseTranscript, extractWorkflowAgentsFromText } from './transcript.mjs';
import { readDshWorkersForConversation, clearDshWorkerCache } from './dsh-workers.mjs';

const UUID_REGEX_GLOBAL = /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/gi;

// 针对 transcript_full.jsonl 中未截断 invoke_subagent 参数的按需缓存（仅在 compact 日志截断了 tool_calls 时兜底）
const fullInvokeCache = new Map();

export function clearSubagentCache() {
  fullInvokeCache.clear();
  clearDshWorkerCache();
}

/**
 * 读取 Antigravity Swarm 成员注册表与集群元信息 (.system_generated/swarm)
 */
export function readSwarmContext(mainConvId) {
  const empty = { title: '', membersById: new Map(), membersByName: new Map(), totalWorkers: 0 };
  if (!mainConvId) return empty;
  const swarmDir = path.join(BRAIN_DIR, mainConvId, '.system_generated', 'swarm');
  const membersPath = path.join(swarmDir, 'members.json');
  if (!fs.existsSync(membersPath)) return empty;

  try {
    const stat = fs.statSync(membersPath);
    const data = JSON.parse(fs.readFileSync(membersPath, 'utf8'));
    let title = data?.title || '';
    if (!title) {
      const swarmJsonPath = path.join(swarmDir, 'swarm.json');
      if (fs.existsSync(swarmJsonPath)) {
        try {
          title = JSON.parse(fs.readFileSync(swarmJsonPath, 'utf8'))?.title || '';
        } catch {}
      }
    }

    const membersObj = data?.members && typeof data.members === 'object' ? data.members : {};
    const membersById = new Map();
    const membersByName = new Map();
    let totalWorkers = 0;

    for (const [memberName, m] of Object.entries(membersObj)) {
      if (!m || typeof m !== 'object') continue;
      const cid = m.conversation_id || '';
      const phaseUpper = String(m.phase || '').toUpperCase();
      const desiredUpper = String(m.desired_state || '').toUpperCase();
      const meta = {
        memberName,
        conversationId: cid,
        swarmRole: m.role || (memberName === 'coordinator' ? 'coordinator' : 'worker'),
        model: m.model || m.applied_model || m.desired_model || '',
        workspaceMode: m.workspace_mode || 'inherit',
        killed: Boolean(m.killed) || phaseUpper === 'KILLED' || desiredUpper === 'KILLED',
        stopped: Boolean(m.stopped) || phaseUpper === 'STOPPED' || desiredUpper === 'STOPPED',
        phase: m.phase || '',
        desiredState: m.desired_state || '',
        wakeMode: m.wake_mode || '',
        mtimeMs: stat.mtimeMs,
      };
      membersByName.set(memberName, meta);
      if (cid) membersById.set(cid, meta);
      if (memberName !== 'coordinator' && cid !== mainConvId) totalWorkers++;
    }

    return { title, membersById, membersByName, totalWorkers };
  } catch {
    return empty;
  }
}

/**
 * 读取 Dynamic Workflow (run_workflow) 派发的全部子代理（SQLite steps 实时表为主，transcript 与 task 日志双保险兜底）
 */
export function readWorkflowContext(mainConvId, parentIndex = null, force = false) {
  const agentsById = new Map();
  if (!mainConvId) return { agentsById, totalWorkflowAgents: 0 };

  const upsert = (ag) => {
    if (!ag || !ag.id || ag.id === mainConvId) return;
    const prev = agentsById.get(ag.id) || {};
    agentsById.set(ag.id, {
      id: ag.id,
      role: ag.role || prev.role || 'Workflow Agent',
      typeName: ag.typeName || prev.typeName || 'research',
      spawnStepIndex: prev.spawnStepIndex || ag.spawnStepIndex || 0,
      spawnTimeMs: prev.spawnTimeMs || ag.spawnTimeMs || 0,
      workflowStepStatus: ag.workflowStepStatus || prev.workflowStepStatus || 0,
      workflowDescription: ag.workflowDescription || prev.workflowDescription || '',
      wfStatus: ag.wfStatus || prev.wfStatus || '',
    });
  };

  // 1) 主数据源：父会话 SQLite steps (step_type=132, run_workflow) 实时渲染树，支持运行中实时发现
  const dbAgents = readWorkflowSubagentsFromDb(mainConvId, { useCache: !force });
  for (const ag of dbAgents) {
    upsert(ag);
  }

  // 2) 兜底源 A：父会话 transcript.jsonl 同步 GENERIC 与异步 SYSTEM_MESSAGE 完成日志
  if (parentIndex?.workflowSubagents instanceof Map) {
    for (const ag of parentIndex.workflowSubagents.values()) {
      upsert(ag);
    }
  }

  // 3) 兜底源 B：run_workflow 后台任务日志文件 (.system_generated/tasks/task-*.log)
  if (Array.isArray(parentIndex?.workflowTaskLogs)) {
    for (const entry of parentIndex.workflowTaskLogs) {
      if (!entry?.logFile || !fs.existsSync(entry.logFile)) continue;
      try {
        const txt = fs.readFileSync(entry.logFile, 'utf8');
        const parsed = extractWorkflowAgentsFromText(txt, {
          spawnStepIndex: entry.spawnStepIndex || 0,
          spawnTimeMs: entry.spawnTimeMs || 0,
          workflowDescription: entry.workflowDescription || '',
        });
        for (const ag of parsed) {
          upsert(ag);
        }
      } catch {}
    }
  }

  return { agentsById, totalWorkflowAgents: agentsById.size };
}

function getFullInvokeCalls(convId, force = false) {
  if (!convId) return [];
  const pFull = path.join(BRAIN_DIR, convId, '.system_generated', 'logs', 'transcript_full.jsonl');
  if (!fs.existsSync(pFull)) return [];

  try {
    const stat = fs.statSync(pFull);
    const cached = !force ? fullInvokeCache.get(convId) : null;
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.calls;
    }

    const calls = [];
    const lines = fs.readFileSync(pFull, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes('invoke_subagent')) continue;
      try {
        const item = JSON.parse(lines[i]);
        if (!Array.isArray(item.tool_calls)) continue;

        const invokeCount = item.tool_calls.filter((tc) => tc?.name === 'invoke_subagent').length;
        const returnedUuids = [];
        for (let j = i + 1; j < Math.min(lines.length, i + 2 + invokeCount * 2); j++) {
          if ((lines[j] || '').includes('"PLANNER_RESPONSE"')) break;
          const matches = (lines[j] || '').match(UUID_REGEX_GLOBAL);
          if (matches) {
            for (const u of matches) {
              if (u !== convId && !returnedUuids.includes(u)) returnedUuids.push(u);
            }
          }
        }

        let uuidCursor = 0;
        for (const tc of item.tool_calls) {
          if (tc?.name !== 'invoke_subagent' || !tc.args) continue;
          const args = typeof tc.args === 'string' ? JSON.parse(tc.args) : tc.args;
          let subs = args.Subagents || args.subagents;
          if (!subs) subs = [args];
          else if (typeof subs === 'string') subs = JSON.parse(subs);
          if (!Array.isArray(subs)) subs = [subs];

          for (const s of subs) {
            const unquote = (v) => String(v || '').trim().replace(/^["']+|["']+$/g, '').trim();
            calls.push({
              role: unquote(s.Role || s.role),
              typeName: unquote(s.TypeName || s.typeName),
              model: unquote(s.Model || s.model),
              prompt: unquote(s.Prompt || s.prompt),
              uuid: returnedUuids[uuidCursor++] || null,
              stepIndex: item.step_index || 0,
            });
          }
        }
      } catch {}
    }

    fullInvokeCache.set(convId, { mtimeMs: stat.mtimeMs, size: stat.size, calls });
    return calls;
  } catch {
    return [];
  }
}

/**
 * 结合时序状态机、SQLite 实时最新步状态、后台任务日志活跃度、父会话调度/错误/空闲通知与描述符状态，给出无滞后且无闪烁的精准状态
 */
export function evaluateSubagentLiveStatus({
  subId,
  descriptor,
  subStats,
  parentIndex,
  dbLatestStep = null,
}) {
  const now = Date.now();
  const swarmMeta = descriptor?.swarmMeta || null;
  const swarmKilled = Boolean(swarmMeta?.killed);
  const swarmStopped = Boolean(swarmMeta?.stopped);
  const swarmPhaseUpper = String(swarmMeta?.phase || '').toUpperCase();
  const workflowMeta = descriptor?.workflowMeta || null;
  const wfStatus = String(workflowMeta?.wfStatus || '').toLowerCase();
  const wfFailed = wfStatus === 'failed' || wfStatus === 'error' || wfStatus === 'cancelled' || wfStatus === 'canceled' || wfStatus === 'timeout';
  const descriptorKilled = descriptor?.state === 'SUBAGENT_STATE_KILLED' || swarmKilled;
  const parentDispatchMs = parentIndex?.dispatchesBySubId?.get(subId) || 0;
  const parentReplyMs = parentIndex?.repliesBySubId?.get(subId) || 0;
  const parentIdleMs = parentIndex?.idlesBySubId?.get(subId) || 0;
  const parentError = parentIndex?.errorsBySubId?.get(subId) || null;
  const parentErrorMs = parentError?.timeMs || 0;
  const swarmKillMs = swarmMeta?.memberName ? parentIndex?.swarmKillsByName?.get(swarmMeta.memberName) || 0 : 0;
  const parentKillMs = Math.max(
    parentIndex?.killsBySubId?.get(subId) || 0,
    swarmKillMs,
    parentIndex?.globalKillTimeMs || 0
  );

  const formatErrorDetail = (msg) => {
    const lower = String(msg || '').toLowerCase();
    if (lower.includes('quota') || lower.includes('resource_exhausted')) return '配额耗尽中止';
    if (lower.includes('404') || lower.includes('not_found')) return '404 异常中止';
    return '异常中止';
  };

  // 情况 1：子代理已被创建，但 transcript.jsonl 尚未刷盘落盘（刚被 invoke_subagent / run_workflow 唤起的前几秒）
  if (!subStats || !subStats._lifecycle) {
    if (descriptorKilled || swarmStopped) {
      return { status: 'STOPPED', statusDetail: swarmKilled ? '已移除' : swarmStopped ? '已停止' : '已终止' };
    }
    if (dbLatestStep?.isCanceled) {
      return { status: 'STOPPED', statusDetail: '已中止' };
    }
    if (parentErrorMs > 0 || dbLatestStep?.isError) {
      return { status: 'STOPPED', statusDetail: formatErrorDetail(parentError?.message || dbLatestStep?.errorText) };
    }
    if (wfFailed) {
      const detail = wfStatus === 'timeout' ? '执行超时' : wfStatus.startsWith('cancel') ? '已取消' : '执行失败';
      return { status: 'STOPPED', statusDetail: detail };
    }
    if (wfStatus === 'done') {
      return { status: 'DONE', statusDetail: '已完成' };
    }
    const spawnAnchorMs = descriptor?.mtimeMs || descriptor?.spawnTimeMs || 0;
    if (
      spawnAnchorMs > 0 &&
      now - spawnAnchorMs < 180_000 &&
      parentKillMs <= spawnAnchorMs &&
      workflowMeta?.workflowStepStatus !== 3
    ) {
      return { status: 'RUNNING', statusDetail: '启动初始化' };
    }
    return { status: 'STOPPED', statusDetail: '未就绪' };
  }

  const lc = subStats._lifecycle;
  const logLastIdx = lc.lastStepIndex || 0;
  const logMtimeMs = subStats._logMtimeMs || lc.lastStepTimeMs || 0;

  // SQLite 实时最新步状态（弥补新版 AGY transcript.jsonl 延迟刷盘及不写 step_type=17 错误步的盲区）
  const dbIsNewerOrSame = Boolean(dbLatestStep && dbLatestStep.idx >= logLastIdx);
  const dbCanceled = Boolean(dbIsNewerOrSame && dbLatestStep.isCanceled);
  const dbError = Boolean(dbIsNewerOrSame && dbLatestStep.isError);
  const dbActiveRunning = Boolean(
    dbLatestStep &&
    dbLatestStep.idx > logLastIdx &&
    dbLatestStep.isRunning &&
    (!dbLatestStep.dbMtimeMs || now - dbLatestStep.dbMtimeMs < 10 * 60 * 1000)
  );
  const lastActivityMs = Math.max(
    lc.lastStepTimeMs || 0,
    logMtimeMs,
    dbActiveRunning && dbLatestStep?.dbMtimeMs ? dbLatestStep.dbMtimeMs : 0
  );

  // 情况 2：父会话刚刚向该子代理追加发送了新指令（send_message），消息尚在投递或模型正在预填充
  const hasErrorAfterDispatch = parentErrorMs >= parentDispatchMs && parentErrorMs > 0;
  const hasKillAfterDispatch = parentKillMs >= parentDispatchMs && parentKillMs > 0;
  if (
    parentDispatchMs > (lc.lastStepTimeMs || 0) &&
    now - parentDispatchMs < 180_000 &&
    !hasKillAfterDispatch &&
    !hasErrorAfterDispatch &&
    !descriptorKilled &&
    !swarmStopped &&
    !dbCanceled &&
    !dbError
  ) {
    return { status: 'RUNNING', statusDetail: '处理新指令' };
  }

  // 情况 3：当前执行周期已完整收尾且已向父代理交付汇报（含 workflow finish 工具自然收尾、AGY gone idle 通知，免疫后续清理）
  const hasIdleInCurrentCycle =
    parentIdleMs >= (lc.cycleStartTimeMs || 0) &&
    parentIdleMs > 0 &&
    parentDispatchMs <= parentIdleMs;
  const hasRepliedInCurrentCycle =
    lc.repliedInCycle ||
    lc.finishedByTool ||
    hasIdleInCurrentCycle ||
    parentReplyMs >= (lc.cycleStartTimeMs || 0);
  if (lc.cycleState === 'TURN_CONCLUDED' && hasRepliedInCurrentCycle && !dbActiveRunning) {
    return { status: 'DONE', statusDetail: '已完成' };
  }
  if (
    hasIdleInCurrentCycle &&
    !dbActiveRunning &&
    !dbCanceled &&
    !dbError &&
    lc.cycleState !== 'CANCELED_HALTED' &&
    lc.cycleState !== 'ERROR_HALTED'
  ) {
    return { status: 'DONE', statusDetail: '已完成' };
  }
  if (wfStatus === 'done' && !wfFailed) {
    return { status: 'DONE', statusDetail: '已完成' };
  }
  if (wfFailed && !lc.finishedByTool) {
    const detail = wfStatus === 'timeout' ? '执行超时' : wfStatus.startsWith('cancel') ? '已取消' : '执行失败';
    return { status: 'STOPPED', statusDetail: detail };
  }
  // 子代理发完 send_message 且进入 GENERIC:DONE 后若无新推理步，缩短过渡等待（有 DB 校验 3s，否则 10s）
  const postReplyGraceMs = dbLatestStep ? 3_000 : 10_000;
  if (
    hasRepliedInCurrentCycle &&
    lc.cycleState === 'AWAITING_MODEL' &&
    !dbActiveRunning &&
    now - lastActivityMs >= postReplyGraceMs
  ) {
    return { status: 'DONE', statusDetail: '已完成' };
  }

  // 情况 4：被显式 kill、取消（CANCELED）、异常报错（含 SQLite step_type=17 / 父会话 system 错误通知）或重启中断
  if (lc.cycleState === 'CANCELED_HALTED' || dbCanceled) {
    return { status: 'STOPPED', statusDetail: swarmKilled ? '已移除' : '已中止' };
  }

  const parentErrorInCycle =
    parentErrorMs > 0 &&
    parentErrorMs >= Math.max(lc.cycleStartTimeMs || 0, parentDispatchMs || 0);
  if (parentErrorInCycle) {
    return { status: 'STOPPED', statusDetail: formatErrorDetail(parentError?.message) };
  }

  if (lc.cycleState === 'ERROR_HALTED' || dbError) {
    return { status: 'STOPPED', statusDetail: formatErrorDetail(lc.errorMessage || dbLatestStep?.errorText) };
  }

  // 兼容 manage_subagents(kill) 时间戳与子代理末尾落盘之间存在数秒时间差（kill 后无新 dispatch 即视为已终止）
  const killedAfterSpawn =
    parentKillMs > 0 &&
    parentDispatchMs <= parentKillMs &&
    parentKillMs >= (lc.spawnTimeMs || 0) &&
    (parentKillMs + 30_000 >= (lc.lastStepTimeMs || 0) || parentKillMs >= (lc.cycleStartTimeMs || 0));

  const killedDuringActiveRun =
    descriptorKilled ||
    swarmStopped ||
    lc.interruptedByRestart ||
    killedAfterSpawn;

  if (killedDuringActiveRun) {
    // 若在重启/清理发生前早已自然结束发言超过 10 秒，保留其 DONE 状态而非误标 STOPPED
    if (
      lc.cycleState === 'TURN_CONCLUDED' &&
      parentKillMs > (lc.lastStepTimeMs || 0) + 10_000 &&
      !descriptorKilled &&
      !swarmStopped
    ) {
      return { status: 'DONE', statusDetail: '已完成' };
    }
    return { status: 'STOPPED', statusDetail: swarmKilled ? '已移除' : swarmStopped ? '已停止' : '已中止' };
  }

  // 情况 4.8：Swarm Worker 调用 swarm_wait 或 members.json 已切入 WAITING/mentions 待命态，等待下一条 @mention 唤醒
  if (
    lc.cycleState === 'WAITING_BOARD' ||
    swarmPhaseUpper === 'WAITING' ||
    (swarmMeta?.wakeMode === 'mentions' && lc.cycleState === 'AWAITING_MODEL' && !dbActiveRunning)
  ) {
    return { status: 'WAITING', statusDetail: '看板待命' };
  }

  // 情况 5：子代理主动挂起当前轮次，等待后台任务（如 C++ 编译、自动化测试）完成唤醒
  if (lc.cycleState === 'WAITING_BG_TASK') {
    let latestBgLogMtime = 0;
    if (Array.isArray(lc.activeBgTaskLogs)) {
      for (const taskLog of lc.activeBgTaskLogs) {
        try {
          if (fs.existsSync(taskLog)) {
            const m = fs.statSync(taskLog).mtimeMs;
            if (m > latestBgLogMtime) latestBgLogMtime = m;
          }
        } catch {}
      }
    }
    const bgAnchorMs = Math.max(lastActivityMs, latestBgLogMtime);
    // 后台大型编译或全量测试允许最长 30 分钟静默等待
    if (now - bgAnchorMs < 30 * 60 * 1000) {
      return { status: 'RUNNING', statusDetail: '等待后台任务' };
    }
    return { status: 'STOPPED', statusDetail: '后台任务超时' };
  }

  // 情况 6：子代理唤起了下级子代理并等待其回调唤醒
  if (lc.cycleState === 'WAITING_SUBAGENT') {
    if (now - lastActivityMs < 20 * 60 * 1000) {
      return { status: 'RUNNING', statusDetail: '等待子代理' };
    }
    return { status: 'STOPPED', statusDetail: '等待超时' };
  }

  // 情况 7：正处于工具同步执行、上下文自动压缩恢复或深度思考解码中
  if (
    dbActiveRunning ||
    lc.cycleState === 'COMPACTING' ||
    lc.cycleState === 'EXECUTING_TOOLS' ||
    lc.cycleState === 'AWAITING_MODEL' ||
    lc.cycleState === 'WORKING'
  ) {
    // 深度思考模型与上下文压缩预填充耗时较长，给予 10 分钟活跃窗口避免中途闪断为 STOPPED
    if (now - lastActivityMs < 10 * 60 * 1000) {
      if (dbActiveRunning) {
        return {
          status: 'RUNNING',
          statusDetail: dbLatestStep.isGenerating ? '模型推理中' : '执行工具中',
        };
      }
      const detailMap = {
        COMPACTING: '上下文压缩中',
        EXECUTING_TOOLS: '执行工具中',
        AWAITING_MODEL: '模型推理中',
        WORKING: '模型推理中',
      };
      return { status: 'RUNNING', statusDetail: detailMap[lc.cycleState] || '运行中' };
    }
    return { status: 'STOPPED', statusDetail: '响应超时' };
  }

  // 情况 8：模型无后续工具调用自然结束发言（即使未显式调用 send_message）
  if (lc.cycleState === 'TURN_CONCLUDED') {
    if (now - lastActivityMs < 3_000) {
      return { status: 'RUNNING', statusDetail: '收尾中' };
    }
    return { status: 'DONE', statusDetail: '已完成' };
  }

  return { status: 'STOPPED', statusDetail: '异常停止' };
}

/**
 * 解析单个子代理 / Workflow Agent / Swarm Worker 的 Role、TypeName 与真实运行模型信息
 */
function resolveSubagentMetadata({
  subId,
  mainConvId,
  mainModel,
  descriptor,
  subStats,
  parentIndex,
  force = false,
}) {
  const swarmMeta = descriptor?.swarmMeta || null;
  const workflowMeta = descriptor?.workflowMeta || null;
  let role =
    descriptor?.role ||
    (swarmMeta
      ? `Swarm Worker (${swarmMeta.memberName})`
      : workflowMeta
        ? workflowMeta.role || 'Workflow Agent'
        : 'Subagent Worker');
  let typeName =
    descriptor?.typeName ||
    (swarmMeta ? swarmMeta.swarmRole || 'worker' : workflowMeta ? workflowMeta.typeName || 'research' : 'subagent');
  let rawModel =
    swarmMeta?.model ||
    (swarmMeta?.memberName ? parentIndex?.swarmModelsByName?.get(swarmMeta.memberName) : '') ||
    descriptor?.model ||
    '';
  const parentOwnerId = subStats?._lifecycle?.parentOwnerId || mainConvId;

  const tryMatchFromCalls = (calls) => {
    if (!Array.isArray(calls) || calls.length === 0) return null;
    let match = calls.find((c) => c.uuid && c.uuid.toLowerCase() === subId.toLowerCase());
    if (!match && role && role !== 'Subagent Worker') {
      match = calls.find((c) => c.role && c.role.toLowerCase() === role.toLowerCase());
    }
    if (!match && subStats?._lifecycle?.firstPromptSnippet) {
      const snippet = subStats._lifecycle.firstPromptSnippet;
      match = calls.find((c) => c.prompt && c.prompt.length >= 20 && snippet.includes(c.prompt.slice(0, 50)));
    }
    return match || null;
  };

  // 非 Swarm / Workflow 节点时优先从主会话 invoke_subagent 调用中反查参数
  if (!swarmMeta && !workflowMeta && (!rawModel || rawModel === 'inherit' || role === 'Subagent Worker')) {
    let matched = tryMatchFromCalls(parentIndex?.invokeCalls || []);
    // 若 compact 日志因超长 Prompt 截断了 tool_calls，再按需回查 transcript_full.jsonl
    if (!matched || !matched.model) {
      const fullCalls = getFullInvokeCalls(parentOwnerId, force);
      matched = tryMatchFromCalls(fullCalls) || matched;
    }
    if (matched) {
      if (matched.role && role === 'Subagent Worker') role = matched.role;
      if (matched.typeName && typeName === 'subagent') typeName = matched.typeName;
      if (matched.model) rawModel = matched.model;
    }
  }

  // 查询 SQLite 会话库中的实际推理模型展示名，缺失时回退 transcript 中的 PLANNER_RESPONSE.model
  const dbModelInfo = readConversationDbModel(subId);
  const plannerModelFallback = subStats?._latestPlannerModelId || '';
  const plannerFallbackDisplay = plannerModelFallback
    ? normalizeCanonicalModel(plannerModelFallback, '').displayName
    : '';
  const resolvedDisplayName =
    dbModelInfo?.displayName ||
    (plannerFallbackDisplay && plannerFallbackDisplay !== 'Unknown Model' ? plannerFallbackDisplay : '');

  // browser 子代理未显式传模型时平台默认使用 flash；Swarm / Workflow 节点优先直接使用真实运行模型而非误标 inherit
  if (!rawModel) {
    if (typeName === 'browser') {
      rawModel = 'flash';
    } else if ((swarmMeta || workflowMeta) && (resolvedDisplayName || plannerModelFallback)) {
      rawModel = resolvedDisplayName || plannerModelFallback;
    } else {
      rawModel = 'inherit';
    }
  }

  const parentEffectiveModel =
    parentOwnerId === mainConvId ? mainModel : detectConversationModel(parentOwnerId);
  const modelInfo = formatSubagentModelInfo(rawModel, parentEffectiveModel, resolvedDisplayName);

  return {
    role,
    typeName,
    ...modelInfo,
    resolvedModelName: resolvedDisplayName,
    isSwarm: Boolean(swarmMeta),
    swarmMemberName: swarmMeta?.memberName || '',
    workspaceMode: swarmMeta?.workspaceMode || '',
    isWorkflow: Boolean(workflowMeta),
    workflowDescription: workflowMeta?.workflowDescription || '',
    parentId: parentOwnerId,
  };
}

/**
 * 获取主会话关联的全部 Subagents 实时状态与统计列表
 */
export function getSubagentsForConversation(mainConvId, mainStats, { maxWindowOverride = 0, force = false } = {}) {
  const parentIndex = mainStats?._parentIndex || {
    invokeCalls: [],
    discoveredSubIds: new Map(),
    dispatchesBySubId: new Map(),
    repliesBySubId: new Map(),
    killsBySubId: new Map(),
    globalKillTimeMs: 0,
  };
  const mainModel = mainStats?.detectedModel || mainStats?.model || '';

  // 合并权威描述符目录 (.system_generated/subagents)、Swarm 成员表、Dynamic Workflow (run_workflow) 节点与主会话日志 UUID
  const swarmCtx = readSwarmContext(mainConvId);
  const workflowCtx = readWorkflowContext(mainConvId, parentIndex, force);
  const subagentsMap = new Map();
  const subDir = path.join(BRAIN_DIR, mainConvId, '.system_generated', 'subagents');
  if (fs.existsSync(subDir)) {
    try {
      for (const f of fs.readdirSync(subDir)) {
        if (!f.endsWith('.json')) continue;
        const fullPath = path.join(subDir, f);
        try {
          const stat = fs.statSync(fullPath);
          const sd = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
          const sid = sd.conversationId || f.replace(/\.json$/i, '');
          if (sid) {
            const sm = swarmCtx.membersById.get(sid) || null;
            subagentsMap.set(sid, {
              id: sid,
              role: sd.subagentDescriptor?.role || (sm ? `Swarm Worker (${sm.memberName})` : 'Subagent Worker'),
              typeName: sd.subagentDescriptor?.typeName || (sm ? sm.swarmRole || 'worker' : 'subagent'),
              model: sd.subagentDescriptor?.model || sm?.model || '',
              state: sm?.killed ? 'SUBAGENT_STATE_KILLED' : sd.state || 'SUBAGENT_STATE_ALIVE',
              spawnStepIndex: sd.spawnStepIndex || 0,
              mtimeMs: Math.max(stat.mtimeMs, sm?.mtimeMs || 0),
              hasAuthoritativeDescriptor: true,
              swarmMeta: sm,
            });
          }
        } catch {}
      }
    } catch {}
  }

  for (const [sid, sm] of swarmCtx.membersById.entries()) {
    if (sid !== mainConvId && sm.memberName !== 'coordinator' && !subagentsMap.has(sid)) {
      subagentsMap.set(sid, {
        id: sid,
        role: `Swarm Worker (${sm.memberName})`,
        typeName: sm.swarmRole || 'worker',
        model: sm.model || '',
        state: sm.killed ? 'SUBAGENT_STATE_KILLED' : 'SUBAGENT_STATE_ALIVE',
        spawnStepIndex: 0,
        mtimeMs: sm.mtimeMs || 0,
        hasAuthoritativeDescriptor: true,
        swarmMeta: sm,
      });
    }
  }

  for (const [sid, wm] of workflowCtx.agentsById.entries()) {
    if (sid !== mainConvId) {
      const existing = subagentsMap.get(sid);
      if (existing) {
        existing.workflowMeta = wm;
        existing.hasAuthoritativeDescriptor = true;
        if (!existing.spawnStepIndex && wm.spawnStepIndex) existing.spawnStepIndex = wm.spawnStepIndex;
      } else {
        subagentsMap.set(sid, {
          id: sid,
          role: wm.role || 'Workflow Agent',
          typeName: wm.typeName || 'research',
          model: '',
          state: 'SUBAGENT_STATE_ALIVE',
          spawnStepIndex: wm.spawnStepIndex || 0,
          spawnTimeMs: wm.spawnTimeMs || 0,
          mtimeMs: wm.spawnTimeMs || 0,
          hasAuthoritativeDescriptor: true,
          workflowMeta: wm,
        });
      }
    }
  }

  for (const [sid, fallbackMeta] of parentIndex.discoveredSubIds.entries()) {
    if (sid !== mainConvId && !subagentsMap.has(sid)) {
      subagentsMap.set(sid, {
        ...fallbackMeta,
        hasAuthoritativeDescriptor: false,
      });
    }
  }

  const result = [];
  const nativeCardById = new Map();
  const subagentSources = [];

  // 递归收集某个 AGY 子代理及其下级子代理（最多向下 2 层）的 dsh_spawn 线索，挂靠到该可见子代理名下
  const collectNestedDshHints = (subStats, baseSpawnStep, depth = 0, visited = new Set()) => {
    const collected = new Map();
    const pIdx = subStats?._parentIndex;
    if (!pIdx) return collected;
    if (pIdx.dshWorkers instanceof Map) {
      for (const [tid, h] of pIdx.dshWorkers.entries()) {
        collected.set(tid, {
          ...h,
          spawnStepIndex: h?.spawnStepIndex || baseSpawnStep || 0,
        });
      }
    }
    if (depth < 2 && pIdx.discoveredSubIds instanceof Map) {
      for (const childId of pIdx.discoveredSubIds.keys()) {
        if (!childId || childId === mainConvId || subagentsMap.has(childId) || visited.has(childId)) continue;
        visited.add(childId);
        const childLog = path.join(BRAIN_DIR, childId, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(childLog)) continue;
        const childStats = parseTranscript(childLog, { maxWindowOverride, force });
        if (!childStats?._lifecycle?.isSubagentTranscript) continue;
        const childMap = collectNestedDshHints(childStats, baseSpawnStep, depth + 1, visited);
        for (const [tid, h] of childMap.entries()) {
          if (!collected.has(tid)) collected.set(tid, h);
        }
      }
    }
    return collected;
  };

  for (const [subId, desc] of subagentsMap.entries()) {
    const subLog = path.join(BRAIN_DIR, subId, '.system_generated', 'logs', 'transcript.jsonl');
    const dbLatestStep = readConversationDbLatestStep(subId, { useCache: !force });

    if (!fs.existsSync(subLog)) {
      // 仅对权威描述符刚创建但日志尚未落盘的新生子代理展示初始化态
      if (!desc.hasAuthoritativeDescriptor) continue;
      const live = evaluateSubagentLiveStatus({
        subId,
        descriptor: desc,
        subStats: null,
        parentIndex,
        dbLatestStep,
      });
      if (live.status !== 'RUNNING') continue;

      const resolved = resolveSubagentMetadata({
        subId,
        mainConvId,
        mainModel,
        descriptor: desc,
        subStats: null,
        parentIndex,
        force,
      });
      const initCard = {
        id: subId,
        role: resolved.role,
        typeName: resolved.typeName,
        model: resolved.model,
        modelKey: resolved.modelKey,
        modelBadge: resolved.modelBadge,
        modelDesc: resolved.modelDesc,
        rawModel: resolved.rawModel,
        resolvedModelName: resolved.resolvedModelName,
        isSwarm: resolved.isSwarm,
        swarmMemberName: resolved.swarmMemberName,
        workspaceMode: resolved.workspaceMode,
        isWorkflow: resolved.isWorkflow,
        workflowDescription: resolved.workflowDescription,
        spawnStepIndex: desc.spawnStepIndex || 0,
        steps: 0,
        turns: 0,
        status: live.status,
        statusDetail: live.statusDetail,
        tokPerSec: 0,
        tps: 0,
        medianTps: 0,
        recentTps: 0,
        e2eTps: 0,
        ttft: 0,
        recentTtft: 0,
        inputTokens: 0,
        cacheTokens: 0,
        totalPromptTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        responseTokens: 0,
        sessionThinkingTokens: 0,
        sessionResponseTokens: 0,
        totalTokens: 0,
        cacheHitRate: 0,
        cacheGrade: classifyCacheHit(0, 0),
        sessionInputTokens: 0,
        sessionCacheTokens: 0,
        sessionTotalTokens: 0,
        compactions: { count: 0, totalReclaimedTokens: 0, lastCompaction: null },
        childDshWorkers: [],
      };
      result.push(initCard);
      nativeCardById.set(subId, initCard);
      subagentSources.push({
        subId,
        role: resolved.role,
        spawnStepIndex: desc.spawnStepIndex || 0,
        dshWorkers: new Map(),
      });
      continue;
    }

    const subStats = parseTranscript(subLog, { maxWindowOverride, force });
    if (!subStats) continue;

    // 过滤掉正文中误匹配到的顶层独立用户会话 UUID，或属于其他父会话的子代理 UUID
    const belongsToOtherParent =
      subStats._lifecycle?.parentOwnerId && subStats._lifecycle.parentOwnerId !== mainConvId;
    if (!desc.hasAuthoritativeDescriptor && (!subStats._lifecycle?.isSubagentTranscript || belongsToOtherParent)) {
      continue;
    }

    const live = evaluateSubagentLiveStatus({
      subId,
      descriptor: desc,
      subStats,
      parentIndex,
      dbLatestStep,
    });
    const resolved = resolveSubagentMetadata({
      subId,
      mainConvId,
      mainModel,
      descriptor: desc,
      subStats,
      parentIndex,
      force,
    });

    const card = {
      id: subId,
      role: resolved.role,
      typeName: resolved.typeName,
      model: resolved.model,
      modelKey: resolved.modelKey,
      modelBadge: resolved.modelBadge,
      modelDesc: resolved.modelDesc,
      rawModel: resolved.rawModel,
      resolvedModelName: resolved.resolvedModelName,
      isSwarm: resolved.isSwarm,
      swarmMemberName: resolved.swarmMemberName,
      workspaceMode: resolved.workspaceMode,
      isWorkflow: resolved.isWorkflow,
      workflowDescription: resolved.workflowDescription,
      spawnStepIndex: desc.spawnStepIndex || 0,
      steps: subStats.steps,
      turns: subStats.turns,
      status: live.status,
      statusDetail: live.statusDetail,
      tokPerSec: subStats.tokPerSec || 0,
      tps: subStats.tps || subStats.tokPerSec || 0,
      medianTps: subStats.medianTps || subStats.recentTps || 0,
      recentTps: subStats.recentTps || 0,
      peakTps: subStats.peakTps || subStats.tps || 0,
      sessionAvgTps: subStats.sessionAvgTps || subStats.tps || 0,
      e2eTps: subStats.e2eTps || 0,
      ttft: subStats.ttft || 0,
      recentTtft: subStats.recentTtft || 0,
      inputTokens: subStats.inputTokens,
      cacheTokens: subStats.cacheTokens,
      totalPromptTokens: subStats.totalPromptTokens,
      outputTokens: subStats.outputTokens,
      thinkingTokens: subStats.thinkingTokens,
      responseTokens: subStats.responseTokens,
      sessionThinkingTokens: subStats.sessionThinkingTokens,
      sessionResponseTokens: subStats.sessionResponseTokens,
      totalTokens: subStats.totalTokens,
      cacheHitRate: subStats.cacheHitRate,
      cacheGrade: subStats.sessionCacheGrade || classifyCacheHit(subStats.cacheHitRate, subStats.sessionCacheTokens),
      sessionInputTokens: subStats.sessionInputTokens,
      sessionCacheTokens: subStats.sessionCacheTokens,
      sessionTotalTokens: subStats.sessionTotalTokens,
      compactions: subStats.compactions,
      childDshWorkers: [],
    };
    result.push(card);
    nativeCardById.set(subId, card);

    const nestedDsh = collectNestedDshHints(subStats, desc.spawnStepIndex || 0, 0, new Set([subId]));
    subagentSources.push({
      subId,
      role: resolved.role,
      spawnStepIndex: desc.spawnStepIndex || 0,
      dshWorkers: nestedDsh,
    });
  }

  const getStatusPriority = (s) => (s === 'RUNNING' ? 0 : s === 'WAITING' ? 1 : s === 'DONE' ? 2 : 3);

  // 追加本会话及其下属 AGY Subagents 唤起的全部 DSH Worker：
  // 由 Subagent 唤起的挂载到对应父卡片 childDshWorkers 下形成层级；主会话直接唤起的展示在顶层
  try {
    const dshWorkers = readDshWorkersForConversation(parentIndex, {
      force,
      mainConvId,
      subagentSources,
    });
    for (const dw of dshWorkers) {
      const parentCard = dw.parentSubagentId ? nativeCardById.get(dw.parentSubagentId) : null;
      if (parentCard) {
        parentCard.childDshWorkers.push(dw);
      } else {
        result.push(dw);
      }
    }
  } catch {}

  for (const card of nativeCardById.values()) {
    if (card.childDshWorkers.length > 1) {
      card.childDshWorkers.sort((a, b) => {
        const pDiff = getStatusPriority(a.status) - getStatusPriority(b.status);
        if (pDiff !== 0) return pDiff;
        if ((a.spawnStepIndex || 0) !== (b.spawnStepIndex || 0)) {
          return (a.spawnStepIndex || 0) - (b.spawnStepIndex || 0);
        }
        return (a.spawnTimeMs || 0) - (b.spawnTimeMs || 0);
      });
    }
  }

  // 二级排序：RUNNING 置顶，其次包含运行中子 DSH 的父卡片与 WAITING（看板待命），再次 DONE，最后 STOPPED；同级内保持创建步序稳定不跳动
  const getEffectivePriority = (item) => {
    const base = getStatusPriority(item.status);
    if (base > 0 && Array.isArray(item.childDshWorkers) && item.childDshWorkers.some((c) => c.status === 'RUNNING')) {
      return 0.5;
    }
    return base;
  };
  result.forEach((item, idx) => {
    item._order = idx;
  });
  result.sort((a, b) => {
    const pDiff = getEffectivePriority(a) - getEffectivePriority(b);
    if (pDiff !== 0) return pDiff;
    if ((a.spawnStepIndex || 0) !== (b.spawnStepIndex || 0)) {
      return (a.spawnStepIndex || 0) - (b.spawnStepIndex || 0);
    }
    return (a._order || 0) - (b._order || 0);
  });
  result.forEach((item) => {
    delete item._order;
  });

  return result;
}
