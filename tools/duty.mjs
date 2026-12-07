/**
 * 值班员本地服务启动入口。
 *
 * 用法：
 *   node tools/bench.mjs > /tmp/bench.json   # 先起台架，首行是地址
 *   node tools/duty.mjs /tmp/bench.json [fixtures/station.json]
 *
 * 输出一行 JSON：{ "api": <port> }，值班员与办公室用 JSON 行协议连接。
 */
import { readFile } from 'node:fs/promises';
import { startDuty } from '../src/duty.mjs';

const [addressesFile, fixtureFile] = process.argv.slice(2);
if (!addressesFile) {
  process.stderr.write('用法: node tools/duty.mjs <台架地址.json> [现场资料.json]\n');
  process.exit(1);
}
const addresses = JSON.parse((await readFile(addressesFile, 'utf8')).split('\n')[0]);
const fixturePath = fixtureFile ?? new URL('../fixtures/station.json', import.meta.url);
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));

const duty = await startDuty({ addresses, parameters: fixture.parameters });
process.stdout.write(JSON.stringify({ api: duty.port }) + '\n');

const stop = () => duty.close().then(() => process.exit(0));
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
