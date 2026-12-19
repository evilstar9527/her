# companion-mail — her 的邮箱 companion@example.org

Cloudflare Email Routing 收信 → 本 Worker → KV 队列；发信只能发到 用户 已验证的 demoowner@example.com。

部署前请在 `wrangler.toml` 中填写自己的账号、命名空间和已验证的邮件地址。使用 `npx wrangler secret put COMPANION_MAIL_TOKEN` 设置访问凭据。

```sh
npx wrangler deploy        # 部署（本机 wrangler 默认 OAuth 登录）
node --test test/          # MIME 单测
```
