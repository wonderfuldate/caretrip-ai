// 路由注册入口。每个功能模块在 server/routes/ 下新建一个文件，导出 register(router, ctx)，并在这里调用。
import type { AppContext } from '../app';
import type { Router } from '../http/router';
import { register as registerAsk } from './ask';
import { register as registerCare } from './care';
import { register as registerCore } from './core';
import { register as registerDemo } from './demo';
import { register as registerElder } from './elder';
import { register as registerHelp } from './help';
import { register as registerMedia } from './media';
import { register as registerMemory } from './memory';
import { register as registerOrder } from './order';
import { register as registerPhoto } from './photo';
import { register as registerPlanner } from './planner';
import { register as registerProfiles } from './profiles';
import { register as registerSpeech } from './speech';
import { register as registerTrip } from './trip';
import { register as registerTripCard } from './tripcard';

export function registerRoutes(router: Router, ctx: AppContext): void {
  registerCore(router, ctx);
  registerTrip(router, ctx);
  registerOrder(router, ctx);
  registerTripCard(router, ctx);
  registerMedia(router, ctx);
  registerPlanner(router, ctx);
  registerDemo(router, ctx);
  registerElder(router, ctx);
  registerAsk(router, ctx);
  registerHelp(router, ctx);
  registerPhoto(router, ctx);
  registerCare(router, ctx);
  registerProfiles(router, ctx);
  registerMemory(router, ctx);
  registerSpeech(router, ctx);
}
