// 仅声明入口；模块装配、订阅注册与启动清理留待实现。
import { App } from './app';
import { loadConfig } from './config';

export async function main(): Promise<void> {
  const config = await loadConfig();
  const app = new App(config);
  await app.start();
}

main().catch((e) => {
  console.error(e);
});
