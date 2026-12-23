import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

// The tests make their projects under os.tmpdir(), which can sit inside a real
// Moe project (a seat's TEMP does). findDaemonInfo looks in 12 folders, the
// given one included, so from 12 levels down no test project reaches `root`.
// Should the search grow, it meets this fake daemon first and teardown fails.
export default async function isolateTemp(): Promise<() => Promise<void>> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moe-plugin-tmp-'));
  const temp = path.join(root, ...Array<string>(12).fill('t'));
  fs.mkdirSync(temp, { recursive: true });

  let connections = 0;
  const fake = net.createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    fake.once('error', reject);
    fake.listen(0, '127.0.0.1', resolve);
  });
  fs.mkdirSync(path.join(root, '.moe'));
  fs.writeFileSync(path.join(root, '.moe', 'daemon.json'), JSON.stringify({
    port: (fake.address() as AddressInfo).port,
    startedAt: new Date().toISOString(),
    projectPath: root,
  }));

  // Test workers start after this and inherit it.
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = temp;

  return async () => {
    await new Promise<void>((resolve) => fake.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
    if (connections > 0) {
      throw new Error(`the tests searched above their temp folder: ${connections} daemon connection(s)`);
    }
  };
}
