![MailHub — One inbox for multiple accounts](docs/images/mailhub.png)

[简体中文](README.md) · [Download for Windows x64](https://github.com/hlk19980333-glitch/MailHub/releases/download/v2.2.2/MailHub-2.2.2-windows-x64.exe) · [SHA-256 checksums](https://github.com/hlk19980333-glitch/MailHub/releases/download/v2.2.2/SHA256SUMS.txt) · [Release notes](https://github.com/hlk19980333-glitch/MailHub/releases/tag/v2.2.2)

**MailHub** is a Windows desktop email client with a unified inbox. Each message shows which account received it. Read a thread, preview an attachment and reply without switching accounts.

The interface is in Chinese. The portable x64 build is unsigned. Quit any previous version from the system tray before upgrading. Gmail and Microsoft accounts require your own OAuth app credentials.

![Unified inbox, account badges and an open message with attachments](docs/images/inbox.png)

## Everyday tasks

- **Triage mail.** Use the arrow keys to read unread messages, star items for later, or select a range with Shift and right-click to archive it.
- **Find an attachment.** Press Ctrl + K, choose server search and filter by sender, folder, date range or attachment status.
- **Follow a conversation.** Expand a thread to reply to a particular message. Open a separate read-only window to keep an earlier message in view.
- **Preview files.** Open images and PDFs up to 32 MB each in the reader. Download other file types to open them locally.

| Conversation in dark mode | Server search |
| :---: | :---: |
| [![Thread and reply controls](docs/images/conversation.png)](docs/images/conversation.png) | [![Search filters](docs/images/search.png)](docs/images/search.png) |

Screenshots show simulated accounts and messages.

## Connect an account

Open the gear menu and choose **添加邮箱账号** (Add account).

| Provider | Setup |
| --- | --- |
| QQ Mail or NetEase 163 | Enable IMAP/SMTP and generate an authorization code. |
| Gmail | In **设置 OAuth 应用密钥**, enter the client ID and secret for a Google desktop OAuth app. |
| Outlook, Hotmail or Microsoft 365 | Enter a Microsoft application client ID, enable public client flows and follow the device sign-in prompts. |
| Other IMAP accounts | Enter the IMAP and SMTP hosts, ports and credentials. |

The public build ships without third-party OAuth credentials. Existing accounts may need to be authorized again.

## Build on Windows

With Node.js 22 and npm installed, run the following commands from the repository root.

```sh
npm ci
npm run electron
```

Run `npm run build` for a portable executable or `npm start` to use the local service at `http://127.0.0.1:8787`.

## Version history

- **2.2.2** introduces the MailHub name and retains the previous data directory.
- **2.2.1** adds automatic pagination and fixes unwanted text selection.
- **2.2.0** adds a resizable message list, account badges and years on older dates.
- **2.1.0** adds collapsible labels and keyword rules.

MailHub connects to your configured mail providers. Local settings and attachments remain in `%APPDATA%\notion-mail-local\mail-data`. Keep account files, tokens and private mail out of [issue reports](https://github.com/hlk19980333-glitch/MailHub/issues/new). See [public](public/) for third-party notices.
