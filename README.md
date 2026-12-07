# 工位对讲终端的可懂范围与停机呼叫交接

本地台架供模拟对讲终端与回声质量联调。现场参数、端口列表和合成来件在 `fixtures/station.json`。通信与控制见 [设备通讯](docs/device.md)。

使用 Node.js 22.14.0，项目没有第三方依赖。`npm test` 运行台架测试。`npm run bench` 启动终端并输出地址。用 Ctrl+C 结束。现场控制端可注入新来件。

## 值班员本地服务

`src/store.mjs` 是维修协调的领域状态机，`src/duty.mjs` 把它接到真实联机的替身设备上。先 `npm run bench` 记下首行地址，再 `npm run duty -- <台架地址.json>` 启动值班服务，输出的 `api` 端口供值班员与办公室用 JSON 行连接。新的现场停机呼叫、回讲、复核与结案都可实办；规则与接口见 [值班员本地服务](docs/duty.md)。
