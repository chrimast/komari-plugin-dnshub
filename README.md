# Komari DNSHub

在 Komari 管理后台里统一管理多家 DNS 服务商的账号、域名和解析记录，并支持 Cloudflare 优选 IP 定时写入。页面布局、配色和暗色模式沿用 [komari-plugin-kns](https://github.com/chrimast/komari-plugin-kns)。

DNS 服务商适配器来自 [CF-Monitor](https://github.com/huilang-me/cf-monitor) 的 DNSHub 模块（MIT），见 `NOTICE`。

## 功能

- 账号：Cloudflare、阿里云、腾讯云 DNSPod、华为云、NameSilo、DNSLA、西部数码。
- 域名与解析：列出域名、搜索记录，添加、修改、暂停/启用、删除记录。
- 优选 IP：预览优选 IP，立即写入，或保存为定时任务（每 5 分钟检查一次到期任务，间隔 1–168 小时）。
- 操作记录：最近 200 条管理操作。
- 在线检查更新：下载的更新包会先校验 SHA-256。

## 安装

1. 从 [Releases](https://github.com/chrimast/komari-plugin-dnshub/releases) 下载 `dnshub.zip`。
2. 在 Komari 后台的插件页面上传并启用。要求 Komari 1.4.3 或更新版本。
3. 在后台打开“DNS 管理”页面（仅管理员可见）。

## 数据与安全

- 凭证保存在 Komari 插件存储目录的 `dnshub/state.json`（权限 0600），只发送给对应的 DNS 服务商，不会返回给浏览器。
- 所有接口要求 Komari 管理员；写入请求必须来自同源页面或带 Bearer 身份。
- 厂商返回的错误信息中的凭证会被替换为 `***`。
- 状态文件损坏时会改名为 `state.json.corrupt-*` 保留，不会被覆盖。

## 需要注意

- 优选 IP 的数据来自第三方接口 `www.wetest.vip`（内置 key，与 CF-Monitor 相同），不是本插件控制的服务。
- Cloudflare 的“暂停”沿用 CF-Monitor 的做法：给记录名加 `_pause` 后缀，记录并没有被删除，但原名称会暂时失效，恢复时会去掉后缀。
- 每次“写入优选 IP”会新增、修改甚至删除同名记录，请先预览并确认主机记录。

## 开发

```bash
npm install          # 仅用于打包 dnshub/core.js
npm test             # 在 Node 中运行测试
npm run build        # 修改 dnshub/vendor 后重新生成 dnshub/core.js
python3 scripts/package.py   # 生成 dist/dnshub.zip 和 .sha256
```

Komari 的 JS 运行时不是 Node：没有 WebCrypto 和 `TextEncoder`，也不能假定支持 `?.`、`??` 和类字段。因此 `dnshub/vendor` 里保留 CF-Monitor 的适配器源码，由 esbuild 降级打包成 `dnshub/core.js`；`vendor/crypto.js` 与 `vendor/md5.js` 改用 Komari 提供的 `crypto` 模块重写。

## 许可证

MIT，见 `LICENSE` 和 `NOTICE`。
