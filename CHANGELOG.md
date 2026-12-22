# Changelog

## 1.0.5

- 插件更新栏与 WAF 布局统一，操作按钮随窄屏换行。

## 1.0.4

- 在插件更新栏添加 DNSHub 的 GitHub 仓库链接。

## 1.0.3

- Removed the page-only theme switch (跟随 / 亮色 / 暗色) from the top bar. The page always follows the Komari theme, reacts when Komari switches, and ignores any preview saved by an older version.
- The empty top bar is hidden on narrow screens.

## 1.0.2

- Fix: after an account was added, the "开始使用" card (with the add-account and check-update buttons) was hidden, so neither could be clicked. The card now stays, switches to an "账号" summary and keeps the add-account button.
- New: a permanent "插件更新" card with check / install buttons, following the KNS flow: check GitHub, confirm, download and verify the package, hand it to Komari in chunks (replaces and restarts the plugin), reload. A failed upload is cancelled and never merged. The page also checks silently at load.

## 1.0.1

- Fix: the plugin page was squeezed to a 300px column and pushed to the right edge, with a large blank area beside Komari's sidebar, when the browser window was 768px to 1023px wide (a phone in desktop-site mode is about 980px). Komari 1.6.2 switches its sidebar to the desktop style from 768px but only gets its two-column admin layout from 1024px, so the iframe's 300px intrinsic width sized the content column. While the page is open it now keeps Komari's two-column layout in that range, and removes the rule when the page unloads.

## 1.0.0

- 首个版本：多厂商 DNS 账号、域名与解析记录管理、Cloudflare 优选 IP 定时写入、操作记录、在线检查更新。
