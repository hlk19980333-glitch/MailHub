![MailHub · 多个邮箱，一个收件箱](docs/images/mailhub.png)

<p align="center">
  <a href="https://github.com/hlk19980333-glitch/MailHub/releases/download/v2.2.2/MailHub-2.2.2-windows-x64.exe"><img src="docs/images/download.svg" alt="下载 MailHub Windows x64 便携版" width="278"></a>
</p>
<p align="center">
  <a href="https://github.com/hlk19980333-glitch/MailHub/releases/latest"><img src="https://img.shields.io/github/v/release/hlk19980333-glitch/MailHub?color=303030" alt="最新版本"></a>
  <a href="https://github.com/hlk19980333-glitch/MailHub/releases"><img src="https://img.shields.io/github/downloads/hlk19980333-glitch/MailHub/total?color=303030" alt="所有 Release 附件累计下载次数" title="所有 Release 附件累计下载次数"></a>
  &nbsp; <a href="README.en.md">English</a> · <a href="使用说明.md">使用说明</a> · <a href="https://github.com/hlk19980333-glitch/MailHub/issues">反馈问题</a>
</p>

**MailHub** 是一款 Windows 本地邮件客户端。把工作和个人邮箱放进同一个收件箱，凭邮件下方的账号标签辨认来源，点开会话就能接着回复。

[下载 Windows x64 便携版 v2.2.2](https://github.com/hlk19980333-glitch/MailHub/releases/download/v2.2.2/MailHub-2.2.2-windows-x64.exe) · [SHA-256 校验文件](https://github.com/hlk19980333-glitch/MailHub/releases/download/v2.2.2/SHA256SUMS.txt) · [发布说明](https://github.com/hlk19980333-glitch/MailHub/releases/tag/v2.2.2)

便携版未签名，下载后可直接运行。升级前请从系统托盘退出旧版。**Gmail 和 Outlook 需要自行配置 OAuth 应用。**

![三栏收件箱中同时显示工作、个人和设计组的邮件，右侧可阅读正文和预览附件](docs/images/inbox.png)

## 从收件到回复

| 想做什么 | 在 MailHub 中操作 |
| --- | --- |
| 快速处理未读邮件 | 切到「未读」，用上下键逐封阅读。蓝点表示未读，金色星标方便回看。 |
| 整理多个账号 | 用发件人或主题关键词自动加标签，也可以按住 Ctrl 或 Shift 多选后右键归档。 |
| 找到上一封带附件的来信 | 按 Ctrl + K，选择「搜索服务器历史邮件」，限定发件人、日期和账号，再勾选「含附件」。 |
| 对照往来邮件 | 展开会话，点击其中一封旁的「回复」。需要对照时，把原邮件放进独立阅读窗口。 |
| 查看附件 | 图片和 PDF 可直接预览，单个文件上限 32 MB。其他格式可下载后打开。 |

| 深色模式 · 展开会话 | 历史搜索 · 筛选附件 |
| :---: | :---: |
| [![深色模式下查看同一主题的往来并回复](docs/images/conversation.png)](docs/images/conversation.png) | [![按发件人、文件夹、日期和附件搜索](docs/images/search.png)](docs/images/search.png) |

截图使用模拟邮箱，点击可查看大图。下载徽章统计所有版本的发布附件，包含源码包和校验文件。

## 第一次添加账号

打开左上角齿轮，选择「添加邮箱账号」。按邮箱类型准备以下信息。

| 邮箱 | 所需配置 |
| --- | --- |
| QQ 邮箱、网易 163 | 开启 IMAP/SMTP，使用邮箱服务商生成的授权码。 |
| Gmail | 在「设置 OAuth 应用密钥」中填写 Google 桌面应用的客户端 ID 和密钥，再登录授权。 |
| Outlook、Hotmail、Microsoft 365 | 填写 Microsoft 应用客户端 ID，启用公共客户端流，按提示进行设备码登录。 |
| 公司邮箱、自定义 IMAP | 填写 IMAP 和 SMTP 服务器地址、端口及账号凭据。 |

公开版不含第三方 OAuth 应用凭据。已有账号可能需要重新授权。更多配置和快捷键见[使用说明](使用说明.md)。

## 版本记录

| 版本 | 主要变化 |
| --- | --- |
| [2.2.2](https://github.com/hlk19980333-glitch/MailHub/releases/tag/v2.2.2) | 正式更名为 MailHub，沿用旧版数据目录。 |
| 2.2.1 | 滚到底部自动加载，修复多选时误选文字。 |
| 2.2.0 | 支持拖动列表宽度、收件账号标签和跨年日期。 |
| 2.1.0 | 新增可折叠标签、重命名和关键词分类。 |

## 本地开发

在 Windows x64 上准备 Node.js 22 和 npm，在仓库根目录运行以下命令。

```sh
npm ci
npm run electron
```

运行 `npm run build` 生成 Windows 便携版。运行 `npm start` 可单独启动本地服务，浏览器访问 `http://127.0.0.1:8787`。

## 数据与反馈

本地配置和附件沿用 `%APPDATA%\notion-mail-local\mail-data` 目录。应用会连接你配置的邮件服务商。[提交问题](https://github.com/hlk19980333-glitch/MailHub/issues/new)时请注明系统版本、客户端版本和复现步骤，请勿附上账号配置、令牌或私人邮件。第三方资源许可见 [public 目录](public/)。
