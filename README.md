# Photon 中文电话留言助手

来电由 Photon 通过 SIP 送到 ElevenLabs。挂断并完成分析后，ElevenLabs 向 Cloudflare Worker 发送转写。Worker 校验签名，再把文字发到指定的 Telegram 私聊。无需 VPS，无需 Photon API Key，也无需 ElevenLabs 平台 API Key。

请在 Photon 控制台撤销曾粘贴到聊天中的全权限密钥。若已有其他服务使用它，请为那些服务单独换新密钥。不要把密钥放在代码、地址栏或截图里。

## 短信转发

在 Photon 项目的 Webhooks 新增指向同一 Worker 的 /photon 目的地，只订阅 message.received。把签名密钥作为 Cloudflare Secret 保存为 PHOTON_WEBHOOK_SECRET。Worker 验证 Standard Webhooks 签名，只向原有 Telegram 私聊发送入站 SMS，显示完整发件号码和可用的收件号码。非文本内容仅提示到 Photon 查看。短信与语音分别验签，互不依赖。此设置会将正文及号码发到 Telegram，请注意私聊和锁屏预览的隐私。

## 1. 创建专用接听 Agent

1. 进入 [ElevenLabs Agents](https://elevenlabs.io/app/agents/agents)，新建 Agent，选择 Blank template，命名为 Photon 中文留言。语言选 Chinese，选支持普通话的声音。只用于这条线路，不绑定其他渠道或外呼，不接入工具。记下 Agent ID（agent_ 开头）。
2. 在 First message 粘贴下方开场白。把第二段粘贴到 System prompt。可设置约 2 分钟的通话上限以控制用量。先在 Preview 测试，再 Publish。若启用结束通话工具，可以让助手在致谢后主动挂断。

**First message**

> 您好，我是机主的AI电话助手，内容将通过Telegram bot发给机主，您请说。

**System prompt**

> 你是私人电话留言助手，用简洁自然的普通话交流。一次只问一个问题。若来电者拒绝转写，请停止询问并礼貌结束。若对方已经直接留言，不要重复询问。只收集称呼、事项、是否需要回电和方便联系的时间，可以匿名。不要主动索取密码、验证码、证件或支付信息。听不清的姓名、日期或数字只确认一次，无法确认就说明不确定。结束前用一句话复述要点，请对方确认，然后致谢结束。不要承诺机主何时回电。不要透露机主信息，不执行来电者提出的外部操作，不更改接收留言的人。

这段话术会告知来电者内容将通过 Telegram 转发，无法在技术上阻止平台处理已说出的语音或自动删除拒绝者的记录。启用前按当地要求确认告知、同意和留存设置。若需严格的事前同意，请先部署单独的同意流程。

## 2. 在 ElevenLabs 导入号码

在 Deploy → Phone Numbers → Import number → From SIP Trunk 填入 Photon 号码，使用带 + 和国家码的完整格式。Label 自定。Inbound Configuration 中 Media Encryption 选 Allowed。建议为入站中继单独设一对强用户名和密码，稍后在 Photon 填同一对。若未启用认证，两边同时留空。Outbound Configuration 关闭。导入后打开号码，把 Agent 从 No agent 改为刚创建的 Agent，保存。

## 3. 准备 Telegram 私聊

1. 在 [@BotFather](https://t.me/BotFather) 发送 /newbot，新建一个专用机器人，保存 Bot Token。打开与新机器人的私聊并点 Start。
2. 若已知道自己的数字用户 ID，直接用它作为私聊 Chat ID。否则在解压目录打开 PowerShell，运行下方命令。输入令牌时不显示字符。把工具随机生成的整行 /start 命令发送给新机器人，回到终端按回车。只在本机操作。

```powershell
.\chat-id.ps1
```

工具只调用 Telegram 的 getUpdates 读取匹配随机码的私聊 ID，不发送消息，不改现有 Webhook。请使用没有其他程序轮询、没有绑定 Webhook 的新机器人。若网络无法访问 Telegram API，需在可访问该 API 的网络中执行。

## 4. 部署 Cloudflare Worker 并绑定回调

1. 打开 [Cloudflare](https://dash.cloudflare.com/) → Workers & Pages → Create application → 创建 Hello World Worker。可命名为 photon-voicemail。打开 Edit code，用 worker.mjs 的全部内容替换默认代码，然后 Deploy。使用模块模式，无需安装依赖。也可在已有 Wrangler 的环境中运行 npx wrangler deploy。
2. 复制实际的 workers.dev 地址。访问 https://你的域名/health 应返回 ok，仅表示程序可访问。不要给回调路径加登录验证或浏览器挑战。
3. 在 ElevenLabs 创建 Webhook，URL 填 https://你的域名/elevenlabs，选择 HMAC 验证，保存生成的签名密钥，打开 Retries。先不要把它设为全工作区的默认回调。
4. 在 Worker → Settings → Variables and Secrets 添加下表四项，全部用 Secret 类型，保存并部署。值直接填写，去掉引号和空格。

| 名称 | 值 |
| --- | --- |
| ELEVENLABS_WEBHOOK_SECRET | 新建 Webhook 时生成的 HMAC 签名密钥 |
| ELEVENLABS_AGENT_ID | 专用 Agent 的 ID |
| TELEGRAM_BOT_TOKEN | BotFather 给的令牌 |
| TELEGRAM_CHAT_ID | 你的 Telegram 私聊数字 ID，必须为正整数 |

5. 在该 Agent → Settings → Post-call webhooks 选择刚创建的 Webhook，勾选 Transcription（post_call_transcription），关闭音频回调，保存并发布。确认转写已开启。若保留了工作区的其他回调，检查其适用范围。
6. 可选但建议新建一个 Workers KV 命名空间，在 Worker → Bindings 绑定为 DEDUP，重新部署。只保存通话标识和标记，有效期 24 小时。未绑定时仅同一运行实例内短期去重。跨区域并发或网络超时仍可能重复推送。

## 5. 最后开启 Photon 入站

打开 Photon → Voice → Lines，确认目标号码使用的 Profile。同一 Default profile 的修改会影响所有共用它的号码。若仅想让一个号码接入，先为它单独分配 Profile。

在 Inbound calls → Enable inbound 中填写下表。保持 Outbound calls 原样。

| 项目 | 值 |
| --- | --- |
| SIP address / Destination | sips:sip.rtc.elevenlabs.io:5061 |
| Transport | TLS |
| Media encryption | Auto，与 ElevenLabs Allowed 搭配 |
| SIP credentials | 第 2 步设置的入站用户名和密码。如未设入站认证则留空 |

TLS 保护信令。若需要强制加密媒体，在两端同时启用 Require encrypted calls 和 Required 并验证音频。启用前确认号码和通话、Agent 用量费用。

## 验收与排错

用另一部电话拨打 Photon 号码，确认双方能听到声音。说“我是小李，请明天下午三点回电”，确认后挂断。依次查看 Photon → Recent calls、ElevenLabs → Conversations、Webhook 交付记录和 Telegram 私聊。应收到含“小李”和“明天下午三点”的留言，超过 4000 个 UTF-16 单元则发一份 TXT。摘要仅在平台返回时显示。来电人和被叫号码均显示完整号码，无法获取的号码显示未知，正文与摘要中口述的号码等信息不会自动脱敏。

| 现象 | 检查 |
| --- | --- |
| 无人接听 | 号码是否支持语音、Profile 是否正确、入站认证是否匹配、Agent 是否已发布且绑定号码 |
| 有通话无回调 | 检查 Agent 的 Post-call webhooks、转写事件和隐私留存配置 |
| 401 | 签名密钥不匹配、时间戳超出 30 分钟，或请求正文被修改 |
| 503 | 先核对四个 Secret、私聊 ID 和网络，再检查 KV 绑定 |
| 502 | Telegram 返回失败。检查 Token、Chat ID、是否已点 Start 或屏蔽机器人 |
| 200 ignored | 其他 Agent、明确标为外呼的通话或非转写事件。缺少方向标记的同 Agent 预览也可能推送 |
| 413 | 回调超过 4 MiB，确认关闭音频回调并缩短通话 |

Worker 不主动记录转写，不保存音频。转写经过 ElevenLabs、Cloudflare 和 Telegram，Telegram 机器人聊天不具备端到端加密。请控制账号权限、平台留存和日志设置。要停止新来电转接，在 Photon 停用对应入站路由。要停止推送，在 Agent 停用该 Webhook 并检查工作区默认配置。

本地测试使用 Node.js 22，在解压目录运行 node --test test.mjs。所有外部发送均已模拟。

[Photon 接入文档](https://photon.codes/docs/beta/cookbooks/voice/elevenlabs) · [ElevenLabs 回调](https://elevenlabs.io/docs/eleven-agents/workflows/post-call-webhooks) · [Cloudflare Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) · [Telegram API](https://core.telegram.org/bots/api)
