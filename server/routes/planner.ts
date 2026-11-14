// 规划助手的接口（需求 3～7；design.md 组件 7、14）：
// - 提交出行信息后自动开始初版方案（onTripRequestSubmitted）；
// - POST /api/chat：子女发一句话；
// - POST /api/care-answer：回答或跳过一个追问，这一批都处理完后自动开始一轮；
// - PATCH、DELETE /api/profile/:id：修改或删除画像条目，然后让 AI 重新评估方案；
// - POST /api/planner/destination：选定 AI 推荐的目的地；
// - POST /api/planner/retry：重新执行上一次出错的那一轮。
// 开始一轮的接口立即返回 202，结果通过 WebSocket 快照推送；正在规划时返回 409“AI 正在规划，请稍等”。
import { z } from 'zod';
import { demoNow } from '../../shared/clock';
import type { AppContext } from '../app';
import { HttpError, readJson, sendJson, type Router } from '../http/router';
import {
  careItemLabel,
  careKey,
  PlannerBusyError,
  PlannerStartError,
  recoverStalePlanning,
  startCareAnswersTurnIfReady,
  startPlannerTurn,
  type PlannerDeps,
  type PlannerTurnInput,
  type StartedTurn,
} from '../planner';
import { onTripRequestSubmitted } from './trip';

const ChatBody = z.object({ text: z.string().trim().min(1, '请输入要对 AI 说的话').max(500, '一次最多 500 字') });
const CareAnswerBody = z.object({
  questionId: z.string().min(1),
  /** null 表示“不清楚，跳过” */
  answer: z.string().trim().max(200, '回答最多 200 字').nullable(),
});
const ProfileBody = z.object({ text: z.string().trim().min(1, '画像内容不能为空').max(200, '画像内容最多 200 字') });
const DestinationBody = z.object({ city: z.string().trim().min(1, '请选择目的地') });

export function plannerDeps(ctx: AppContext): PlannerDeps {
  return { store: ctx.store, dataset: ctx.dataset, gateway: ctx.gateway, logger: ctx.logger };
}

/** 开始一轮；busy 和不能开始的情况转换成 HTTP 错误 */
function start(ctx: AppContext, input: PlannerTurnInput): StartedTurn {
  try {
    return startPlannerTurn(plannerDeps(ctx), input);
  } catch (err) {
    if (err instanceof PlannerBusyError) throw new HttpError(409, err.message);
    if (err instanceof PlannerStartError) throw new HttpError(err.status, err.message);
    throw err;
  }
}

/** 注册了规划助手接口的应用：提交出行信息后只为这些应用开始初版方案 */
const plannerContexts = new WeakSet<AppContext>();
let tripListenerRegistered = false;

/**
 * 提交出行信息后自动开始初版方案。监听在整个进程中只注册一次（多次 register 也不会重复开始），
 * 用事件里的 ctx，并且只处理注册过规划助手接口的应用（测试中可能同时有多个应用）。
 */
function ensureTripListener(): void {
  if (tripListenerRegistered) return;
  tripListenerRegistered = true;
  onTripRequestSubmitted(({ ctx }) => {
    if (!plannerContexts.has(ctx)) return;
    // 重新提交时取消上一次还在进行的规划
    startPlannerTurn(plannerDeps(ctx), { kind: 'initial', supersede: true });
  });
}

export function register(router: Router, ctx: AppContext): void {
  const { store, dataset } = ctx;
  plannerContexts.add(ctx);
  ensureTripListener();
  recoverStalePlanning(store);

  const accepted = (res: Parameters<typeof sendJson>[0], turn: StartedTurn) =>
    sendJson(res, 202, { ok: true, turnId: turn.turnId, kind: turn.kind });

  router.post('/api/chat', async ({ req, res }) => {
    const body = ChatBody.parse(await readJson(req));
    accepted(res, start(ctx, { kind: 'chat', text: body.text }));
  });

  router.post('/api/care-answer', async ({ req, res }) => {
    const body = CareAnswerBody.parse(await readJson(req));
    const answer = body.answer === null || body.answer === '' ? null : body.answer;
    store.update((d) => {
      const q = d.pendingQuestions.find((x) => x.id === body.questionId);
      if (!q) throw new HttpError(404, '这个追问已经回答过，或者已经不需要回答了');
      const key = careKey(q.elderId, q.dimension);
      if (answer === null) {
        if (!d.careAsked.skipped.includes(key)) d.careAsked.skipped.push(key);
      } else {
        if (!d.careAsked.answered.includes(key)) d.careAsked.answered.push(key);
        d.careAsked.skipped = d.careAsked.skipped.filter((k) => k !== key);
      }
      d.pendingQuestions = d.pendingQuestions.filter((x) => x.id !== q.id);
      d.careBatch = [
        ...(d.careBatch ?? []),
        { questionId: q.id, ...(q.elderId !== undefined ? { elderId: q.elderId } : {}), dimension: q.dimension, question: q.text, answer },
      ];
      d.chat.push({ role: 'child', text: `${q.text}—— ${answer ?? '跳过'}`, at: demoNow(d.clock, Date.now()) });
    });
    // 这一批追问都处理完了：把回答一起交给模型（正在规划时等这一轮结束后自动开始）
    const turn = startCareAnswersTurnIfReady(plannerDeps(ctx));
    const remaining = store.get().pendingQuestions.length;
    if (turn) sendJson(res, 202, { ok: true, remaining, started: true, turnId: turn.turnId });
    else sendJson(res, 200, { ok: true, remaining, started: false });
  });

  router.patch('/api/profile/:id', async ({ req, res, params }) => {
    const body = ProfileBody.parse(await readJson(req));
    const turn = start(ctx, {
      kind: 'profile',
      prepare: (d) => {
        const item = d.profile.find((p) => p.id === params.id);
        if (!item) throw new HttpError(404, '画像条目不存在');
        const label = careItemLabel(d.request?.elders ?? [], item.elderId, item.dimension);
        const text = `子女修改了画像：${label}「${item.text}」改为「${body.text}」。`;
        item.text = body.text;
        item.source = 'form';
        delete item.saved;
        return text;
      },
    });
    accepted(res, turn);
  });

  router.delete('/api/profile/:id', ({ res, params }) => {
    const turn = start(ctx, {
      kind: 'profile',
      prepare: (d) => {
        const item = d.profile.find((p) => p.id === params.id);
        if (!item) throw new HttpError(404, '画像条目不存在');
        const label = careItemLabel(d.request?.elders ?? [], item.elderId, item.dimension);
        d.profile = d.profile.filter((p) => p.id !== item.id);
        return `子女删除了画像：${label}「${item.text}」。`;
      },
    });
    accepted(res, turn);
  });

  router.post('/api/planner/destination', async ({ req, res }) => {
    const body = DestinationBody.parse(await readJson(req));
    const dest = dataset.getDestination(body.city) ?? dataset.getDestination(dataset.resolveCity(body.city) ?? '');
    if (!dest) throw new HttpError(400, '请从推荐的目的地中选择');
    const turn = start(ctx, {
      kind: 'destination',
      childText: `就去${dest.city}吧`,
      prepare: (d) => {
        if (!d.request) throw new HttpError(409, '请先提交出行信息');
        if (dest.city === d.request.origin) throw new HttpError(400, '目的地不能和出发地相同');
        if (d.request.destination !== dest.city) delete d.plan;
        d.request.destination = dest.city;
        delete d.destinationOptions;
        return dest.city;
      },
    });
    accepted(res, turn);
  });

  router.post('/api/planner/retry', ({ res }) => {
    accepted(res, start(ctx, { kind: 'retry' }));
  });
}
