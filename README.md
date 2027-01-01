# dsh-cherry-plus

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）里登录 **Cherry Plus**（Cherry Studio 订阅账号），并把该账号可用的 Cherry Cloud 模型作为 DSH 的原生 LLM 提供方使用。

[English](./README.en.md)

## 功能

- **在 DSH 内完成 Cherry Plus 登录**：设置 → **Cherry Plus** 面板里点击“登录 Cherry Plus”，浏览器打开 Cherry 官方账号授权页，授权后自动回到本机回调地址并建立 Cherry Cloud 设备会话。不需要安装或启动 Cherry Studio 桌面端。
- **桌面版、NAS、Docker 镜像都可用**：本机访问 DSH 时回调自动完成；当 DSH 运行在绿联 NAS、Docker 镜像或其他远程服务器上时，授权后浏览器会跳转到打不开的 `127.0.0.1` 地址，把地址栏里的完整链接粘贴回面板即可完成登录。
- **原生 LLM 提供方 `cherry-plus`**：登录后自动拉取账号模型目录，只列出当前套餐/权益可用的对话模型，并以标准模型选择器出现在 DSH 中。
- **两种云端协议**：按模型声明的 `endpoint_type` 自动使用 OpenAI Chat Completions（`/v1/chat/completions`）或 Anthropic Messages（`/v1/messages`），支持流式文本、推理内容、工具调用（含并行工具调用与工具结果回传）、图像输入（模型支持 `image-recognition` 时）与用量统计。
- **会话维护**：访问令牌过期前自动刷新（单飞、轮换保存），推理请求携带 `Idempotency-Key`，遇到 `AUTH_REQUIRED` 时刷新并重放一次；额度耗尽、限流、上下文超限、会话失效等云端错误会映射为 DSH 的标准错误码。
- **本机设置面板**：显示账号、套餐、用量额度、会话有效期与可用模型列表，支持刷新目录与退出登录（退出时会尽力吊销远端会话）。
- **设备签名**：每个 DSH 状态目录生成一把 Ed25519 设备密钥，请求按 Cherry Cloud 的 `cherry-device-signature-v2` 规范签名；机器码优先由系统 UUID 单向派生，在容器或精简 Linux 系统中读不到系统 UUID 时，会在状态目录生成并持久化一个随机机器标识（`machine-id`），重启、升级后保持稳定。

## 环境要求

- DeepSeek Harness `>=0.2.0-rc.1`（`engines.dsh` 声明）
- Node.js `>=20`
- 一个 Cherry Studio 账号（使用 Cherry Plus 订阅或账号自带额度）
- 一个浏览器：可以与 DSH 同机，也可以通过局域网 / 反向代理访问运行在 NAS、Docker 里的 DSH（远程访问时用面板里的“粘贴回调链接”完成登录）

## 安装

推荐通过插件市场安装（见下文，可在市场内更新），或用带完整提交号的命令：

```sh
dsh plugin --profile web add github:RaneVale/dsh-cherry-plus#582811d912146edbe749f0cacb73d1250f32a580
```

也可以不带提交号安装（取默认分支最新提交，但这样安装的副本不会被插件市场判定为可更新）：

```sh
dsh plugin --profile web add github:RaneVale/dsh-cherry-plus
```

重启 `dsh web`（或重开 DSH）后生效。卸载：

```sh
dsh plugin --profile web remove dsh-cherry-plus
```

### 插件市场与更新

本仓库自带 DSH 自定义插件索引（格式 1，每个版本固定到完整提交号的 Git 源）：

`https://raw.githubusercontent.com/RaneVale/dsh-cherry-plus/main/market/index.json`

在 DSH 里打开 **插件 → 发现 → 索引源 → 添加索引源**，粘贴上面的地址，即可搜索到 `dsh-cherry-plus` / `Cherry Plus`（索引列出 1.0.0、1.0.1、1.0.2 全部历史版本）。

- **在市场里安装**：在发现页点击「安装」。索引中的安装规格固定了完整提交号（`git+https://github.com/RaneVale/dsh-cherry-plus.git#<commit>`），这是能在市场里更新的前提。
- **在市场里更新**：本仓库发布新版本并更新 `market/index.json` 后，刷新发现页（索引缓存约 10 分钟）即可看到「更新」按钮；点击并确认后会移除旧版、安装新版，失败会自动恢复旧版。已从市场或带完整提交号安装的副本可一直通过市场升级。
- **可更新条件**：DSH 只会更新锁定到完整 40 位提交号的 Git 安装。用 `dsh plugin add github:RaneVale/dsh-cherry-plus`（未带提交号）安装的副本不会被市场判定为可更新，需要先卸载再按市场方式或带提交号的方式重新安装。
- 插件也已提交到 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/28716) 精选列表（分类 `model`）。该列表自动生成的 DSH 市场索引只收录发布到 npm 的插件，所以在发布 npm 包之前，这个插件不会出现在那个索引里，也无法从那个索引更新（可用上面的自定义索引在 DSH 市场内安装和更新）。

维护者发布新版本时：更新 `package.json` 版本 → 提交 → 把新提交号写入 `market/index.json` 的 `versions`（按版本号降序，保留旧版本）→ 推送。

## 使用

1. 启动 DSH Web，打开 **设置**，在左侧选择 **Cherry Plus**。
2. 点击 **登录 Cherry Plus**。浏览器会打开 `https://auth.cherryai.com.cn` 的授权页（首次点击可能被浏览器拦截弹窗，此时面板里会出现可直接点击的登录链接和复制按钮）。
3. 在浏览器中完成 Cherry 账号登录授权。
   - **DSH 与浏览器在同一台机器上**：授权后会自动回到回调页并提示“Cherry Plus 登录成功”，可以关闭该页；DSH 面板自动变为已登录并显示套餐、额度与模型。
   - **DSH 运行在 NAS / Docker / 远程服务器上**：授权后浏览器会跳到打不开的 `http://127.0.0.1:端口/cloud-auth/callback?...` 地址（连接被拒绝属于正常现象）。复制浏览器地址栏中的**完整链接**，回到 DSH 的 Cherry Plus 面板粘贴到“登录后没有自动回到这里？”输入框，点击 **完成登录**（或按回车）。面板会立即变为已登录。
4. 在 DSH 的模型选择器里选择 **Cherry Plus** 提供方下的模型即可开始对话。

> 登录链接约 10 分钟内有效；点击面板里的“取消登录”会关闭回调端口。凭据保存在 DSH 状态目录中，NAS 上请确保 `~/.dsh`（或 `DSH_HOME`）已挂载到持久卷，这样重建容器后无需重新登录。

## 配置

插件默认无需配置。可在 profile 的 `cordis.patch.yml` 中按行 `id: dsh-cherry-plus` 覆盖：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `stateDir` | `$DSH_HOME/cherry-plus`（默认 `~/.dsh/cherry-plus`） | 保存设备密钥与登录会话的目录，可用环境变量 `DSH_CHERRY_PLUS_STATE_DIR` 覆盖 |
| `clientVersion` | `2.2.12` | 进入 Cherry Cloud 时向服务端声明的 Cherry Studio 客户端版本 |

## 凭据与隐私

- 设备私钥、会话令牌只保存在本机状态目录的 `credentials.json`（权限 0600），不会上传到除 Cherry Cloud 官方域名（`cloud.cherryai.com.cn` / `cloud.cherryai.com`）之外的任何位置。
- 插件不会读取或使用 Cherry Studio 的本地配置；登录走 Cherry 官方 `@cherryinternal/accounts-portal` SDK 的 OAuth + PKCE 流程，设备身份由本插件独立生成。
- 浏览器端设置面板通过本地 HTTP 路由与插件通信；路由要求自定义请求头 `x-dsh-cherry-plus: 1` 且拒绝跨站 `Origin`，其他网页无法读取状态或发起登录/退出。
- 退出登录会先清除本地会话，再尽力调用 `DELETE /api/v1/product-sessions/current` 吊销远端会话。

## 工作原理

- 设置页（`client/client.js`）是手写的惰性 CJS 浏览器模块，通过 `settings.section` 插槽挂载到 DSH 设置页。
- 后端（`src/`）注册一个 `LlmAdapter` 到 DSH 的 LLM 服务，提供方 ID 为 `cherry-plus`；同时通过 `webServer` 提供 `/dsh-cherry-plus/api/*` 的本地接口。
- 云端客户端实现了设备签名、会话刷新与重放、模型目录缓存（默认 60 秒 TTL，登录后自动同步），以及 OpenAI/Anthropic 两种流式协议到 DSH `StreamChunk` 协议的翻译。

## 本地开发与测试

```sh
npm install
npm test                # 单元测试：签名、回调、路由、云端客户端、协议转换（25 项）
npm run check:client    # 浏览器模块冒烟检查
```

测试不访问真实 Cherry Cloud：`test/cloud.test.mjs` 用本地 HTTP 服务模拟 Cherry Cloud 并校验每个请求的设备签名；`test/auth.test.mjs` 用假的账号 SDK 覆盖自动回调与粘贴回调链接两种登录流程；`test/routes.test.mjs` 覆盖插件 HTTP 路由。

## 故障排查

- **点击登录提示“无法连接 Cherry Plus 登录服务”**：检查运行 DSH 的环境是否能访问 `https://config.cherry-ai.com` 与 `https://auth.cherryai.com.cn`。如果 DSH 运行环境配置了 `HTTP_PROXY` / `HTTPS_PROXY`，DSH 会让网络请求遵循该代理设置，请确认代理可用且已将 Cherry 域名加入直连或信任范围。
- **浏览器没有被拉起**：允许 DSH 页面打开弹窗，或复制面板中显示的登录链接手动在浏览器打开；本机访问时回调仍会回到本机端口。
- **登录后浏览器显示“无法访问此网站 / 127.0.0.1 拒绝连接”**：DSH 运行在 NAS、Docker 或远程机器上时属于正常现象。复制地址栏中的完整链接（包含 `code` 与 `state` 参数），粘贴回面板的输入框并点击“完成登录”。
- **NAS / Docker 中提示 `system machine id not found`**：请更新到 1.0.2 及以上；插件在读不到系统 UUID 时会自动在状态目录写入 `machine-id` 作为稳定的本机标识，无需再依赖宿主机的 DMI / `machine-id`。
- **面板显示未登录但凭据文件存在**：会话已在服务端过期或被吊销，重新登录即可。

## 许可

MIT © RaneVale
