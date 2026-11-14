// 已保存的长辈出行画像（需求 24；design.md 组件 13）。画像存 {dataDir}/profiles.json，一键重置不清空。
// - GET /api/profiles：已保存的画像列表；
// - POST /api/profiles/save { elderIds? }：下单后把当前画像保存（覆盖）为这些长辈的画像，默认全部出行长辈；没有订单时 409；
// - POST /api/profiles/decline：子女选择不保存；
// - PATCH /api/profiles/:key/items/:index { text }、DELETE /api/profiles/:key/items/:index、DELETE /api/profiles/:key：
//   修改或删除，立即写盘（删除最后一条时整位长辈的画像一起删除）。
// 带出已保存的画像在提交出行信息时进行，见 server/routes/trip.ts 和 applySavedProfiles。
import { z } from 'zod';
import { demoNow } from '../../shared/clock';
import type { AppContext } from '../app';
import { HttpError, readJson, type Router } from '../http/router';
import { loadSavedProfiles, upsertSavedProfiles, writeSavedProfiles, type SavedProfilesFile } from '../profiles/store';

const SaveBody = z.strictObject({ elderIds: z.array(z.string()).optional() }).optional();
const ItemBody = z.strictObject({
  text: z.string().trim().min(1, '画像内容不能为空').max(200, '画像内容最多 200 字'),
});

export function register(router: Router, ctx: AppContext): void {
  const { store } = ctx;
  const dataDir = ctx.config.dataDir;
  const load = () => loadSavedProfiles(dataDir, ctx.logger);
  const list = (file: SavedProfilesFile) => ({ ok: true, elders: file.elders });

  const findEntry = (file: SavedProfilesFile, key: string) => {
    const i = file.elders.findIndex((e) => e.key === key);
    if (i < 0) throw new HttpError(404, '没有找到这位长辈已保存的画像');
    return i;
  };
  const itemIndex = (raw: string, length: number) => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n >= length) throw new HttpError(404, '画像条目不存在');
    return n;
  };

  router.get('/api/profiles', () => list(load()));

  router.post('/api/profiles/save', async ({ req }) => {
    const body = SaveBody.parse(await readJson(req)) ?? {};
    const state = store.get();
    if (!state.order || !state.request) throw new HttpError(409, '下单后才能保存长辈画像');
    const elders = body.elderIds ? state.request.elders.filter((e) => body.elderIds!.includes(e.id)) : state.request.elders;
    if (elders.length === 0) throw new HttpError(400, '请选择要保存画像的长辈');
    const at = demoNow(state.clock, Date.now());
    const result = upsertSavedProfiles(load(), elders, state.profile, at);
    if (result.saved.length > 0) writeSavedProfiles(dataDir, result.file);
    store.update((d) => {
      d.profileSave = { asked: true, saved: true, at };
    });
    return { ...list(result.file), saved: result.saved.map((e) => e.key), empty: result.empty };
  });

  router.post('/api/profiles/decline', () => {
    const state = store.get();
    if (!state.order) throw new HttpError(409, '还没有订单');
    const at = demoNow(state.clock, Date.now());
    store.update((d) => {
      d.profileSave = { asked: true, saved: false, at };
    });
    return { ok: true };
  });

  router.patch('/api/profiles/:key/items/:index', async ({ req, params }) => {
    const body = ItemBody.parse(await readJson(req));
    const file = load();
    const entry = file.elders[findEntry(file, params.key!)]!;
    const item = entry.items[itemIndex(params.index!, entry.items.length)]!;
    item.text = body.text;
    // 子女改过的条目按子女回答保存
    item.source = 'answer';
    entry.updatedAt = demoNow(store.get().clock, Date.now());
    writeSavedProfiles(dataDir, file);
    return list(file);
  });

  router.delete('/api/profiles/:key/items/:index', ({ params }) => {
    const file = load();
    const i = findEntry(file, params.key!);
    const entry = file.elders[i]!;
    entry.items.splice(itemIndex(params.index!, entry.items.length), 1);
    entry.updatedAt = demoNow(store.get().clock, Date.now());
    if (entry.items.length === 0) file.elders.splice(i, 1);
    writeSavedProfiles(dataDir, file);
    return list(file);
  });

  router.delete('/api/profiles/:key', ({ params }) => {
    const file = load();
    file.elders.splice(findEntry(file, params.key!), 1);
    writeSavedProfiles(dataDir, file);
    return list(file);
  });
}
