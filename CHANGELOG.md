# Changelog

## 1.0.1

- Fix: the plugin page was squeezed to a 300px column and pushed to the right edge, with a large blank area beside Komari's sidebar, when the browser window was 768px to 1023px wide (a phone in desktop-site mode is about 980px). Komari 1.6.2 switches its sidebar to the desktop style from 768px but only gets its two-column admin layout from 1024px, so the iframe's 300px intrinsic width sized the content column. While the page is open it now keeps Komari's two-column layout in that range, and removes the rule when the page unloads.

## 1.0.0

- 首个版本：多厂商 DNS 账号、域名与解析记录管理、Cloudflare 优选 IP 定时写入、操作记录、在线检查更新。
