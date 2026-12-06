# 工位对讲终端的可懂范围与停机呼叫交接

本地台架供模拟对讲终端与回声质量联调。现场参数、端口列表和合成来件在 `fixtures/station.json`。通信与控制见 [设备通讯](docs/device.md)。

使用 Node.js 22.14.0，项目没有第三方依赖。`npm test` 运行台架测试。`npm run bench` 启动终端并输出地址。用 Ctrl+C 结束。现场控制端可注入新来件。
