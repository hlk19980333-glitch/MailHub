# MailHub

MailHub 是一款 Windows 本地多邮箱客户端。通过三栏界面处理 QQ 邮箱、网易 163、Gmail、Outlook、Microsoft 365 和自定义 IMAP 邮箱。

## 下载和运行

在仓库的 **Releases** 中选择 **v2.2.2**，下载 `MailHub-2.2.2-windows-x64.exe`。这是未签名的便携版。升级前，请从托盘退出旧版本。

## 添加账号

- QQ 和 163 邮箱使用 IMAP/SMTP 授权码。
- Gmail 和 Outlook 用户请先在「添加邮箱账号」中打开「设置 OAuth 应用密钥」。公开版不包含第三方 OAuth 客户端凭据。已有授权依赖旧客户端配置时，可能需要重新授权。
- 自定义邮箱可手动填写 IMAP 和 SMTP 服务器。

详见 [使用说明](使用说明.md)。

## 主要功能

- 聚合收件箱、服务器历史搜索、标签和发件人筛选
- 会话阅读、快速回复、图片与 PDF 预览、独立阅读窗口
- 未读提醒、托盘常驻、按需加载历史邮件、可调列表宽度

## 本地开发

使用 Windows x64 和 Node.js 22，按顺序执行以下命令。

```sh
npm ci
npm run electron
```

执行 `npm run build` 生成 Windows 便携版。执行 `npm start` 可单独启动本地服务，浏览器访问 `http://127.0.0.1:8787`。

## 数据与隐私

为了兼容早期版本，Windows 数据目录仍为 `%APPDATA%\notion-mail-local\mail-data`。请保护该目录中的账号配置、令牌和附件，不要将它们附在问题反馈中。应用会与所配置的邮件服务商通信。

第三方资源的许可文本见 [public](public/) 目录。
