# SafeCallRecorder.Extension 安全审核记录

基线为个人仓库 8af3eb1 加本地工作区。Chrome MV3 扩展，TypeScript、原生 DOM、esbuild、npm、Vitest。扩展版本 1.4.80，package.json 的 1.0.0 为私有构建项目版本。只有 package.json 和 package-lock.json 这一套依赖清单。1 个生产直接依赖、7 个开发直接依赖。锁文件从 113 个包条目变为 115 个，含可选平台包。完整清单见 security-dependencies.csv，所有条目都有 integrity，未见 deprecated 标记。

范围为锁文件公告核对、当前项目文本凭据模式扫描、清单、消息处理、Drive 日志和发布配置的防御性检查。未完成 83 个 src 文件逐行审计。未做攻击验证、历史提交扫描、真实账号测试、跨平台安装测试或线上发布。未检查个人音频、浏览器资料或其他项目。

## 问题汇总

|编号|类别|级别|位置（修改后）|状态|
|---|---|---|---|---|
|D1|依赖|Critical|package-lock.json:1716|已修复|
|D2|依赖|High|package.json:16、package-lock.json:1161|已修复|
|D3|依赖|High|package-lock.json:1912|已修复|
|D4|依赖|Medium|package.json:18、package-lock.json:891|已修复|
|C1|代码|Low|src/dashboard.ts:4835|已修复|
|C2|代码|Low|src/dashboard.ts:3595、4446，src/google-drive/upload-service.ts:117|已修复|
|C3|代码|Low|.github/workflows/release.yml:19–21|已修复|
|K1|密钥|Low|.gitignore:5–13|已修复|
|M1|依赖|Low|package-lock.json:1180、1710|建议关注|

依赖采用公告等级，其他为防御性改进的评估等级。没有证据表明生产扩展发生过入侵。

## 依赖及适用条件

直接依赖实际版本为 lamejs 1.2.1、@types/chrome 0.1.43、@types/node 26.1.1、esbuild 0.28.2、fake-indexeddb 6.2.5、TypeScript 5.9.3、happy-dom 21.0.4、Vitest 4.1.12。其他间接依赖包括 PostCSS 8.5.35、rolldown 1.6.0、picomatch 4.0.7、lightningcss 1.33.0。更新时同步刷新了兼容的工具链及平台依赖，未升级生产编码器。

- D1 由 Vitest 引入的 Vite 8.3.4 → 8.4.6。网络暴露的开发服务器存在代码执行风险，8.3 分支修复起点 8.3.7。npm 脚本执行 vitest run 和 esbuild，未见公开开发服务器。见 [公告](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)。
- D2 经批准 happy-dom 20.14.5 → 21.0.4。受影响场景涉及处理不可信模块、外部 HTML 资源或跨域 Cookie。仅 tests/clip-edit.test.ts、local-media-prefetch.test.ts、waveform-single.test.ts 第 2 行选择该环境，未确认有不可信远程输入。20.14.6 仍受两条高危公告影响。见 [模块处理](https://github.com/advisories/GHSA-834v-8h66-3h79)、[资源加载](https://github.com/advisories/GHSA-c8p4-j97h-3vg8)、[Cookie](https://github.com/advisories/GHSA-5fpq-26gf-qwcr)。
- D3 happy-dom 引入 ws 8.21.1 → 8.23.4，最低修复 8.23.0。需与不可信 WebSocket 对端通信，可能耗尽内存。未见项目直接调用。见 [公告](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)。
- D4 Vitest 及 @vitest/mocker 4.1.11 → 4.1.12。涉及暴露的测试服务及 Windows 路径处理，未见启用浏览器模拟服务。见 [模拟注册](https://github.com/advisories/GHSA-qxg6-89mg-rqv8)、[路径校验](https://github.com/advisories/GHSA-xp26-3454-mjgp)。
- M1 npm 发布时间显示 lamejs 1.2.1 为 2021 年，use-strict 1.0.1 为 2015 年。是否停维待确认。未确认仿冒包。构建脚本会修改编码器，建议单独验证编码质量和兼容性再评估替换。

逐项 WebSearch 涵盖 8 个直接依赖及 use-strict、Vite、@vitest/mocker、ws、PostCSS、rolldown、picomatch、lightningcss。其余间接包依赖 npm audit。搜索未命中不能排除风险。npm audit 初次报告 5 个受影响包（含上游连带项），复查为 0。

## 防御性改动及边界

- C1 面板和已有后台、离屏页面共用 isTrustedExtensionSender，并拒绝非对象。降低意外来源触发面板动作的风险。未确认存在外部可达入口。
- C2 若异常包含用户信息，复制控制台日志可能扩大传播。仅保留操作阶段、模式或触发类型。未更改用户错误提示及上传流程。
- C3 标签工作流在依赖安装与构建前禁止 checkout 持久保存 Git 凭据，降低后续步骤读取凭据的机会。现有 Action 使用提交 SHA。发布 job 仍有写权限，建议后续把构建和发布分离，更新固定 SHA 后验证发布。
- K1 .env 与 .env.* 原已忽略，新增常见私钥、证书容器、Google 客户端配置和根目录个人音频忽略规则，允许 .env.example。未删除文件。未发现已跟踪的 .env、PEM、KEY、PFX。扫描覆盖源码、测试、配置、文档和 dist 的常见令牌、私钥头、带密码 URL、Webhook 模式。内置 OAuth secret 为空，客户端 ID 和扩展公钥为公开标识。未确认需迁移的密钥，因此没创建空环境模板。正则无法覆盖任意格式密码。若确认真实密钥曾提交或泄露，必须在对应平台立即作废并重新生成，再清理历史和发布物。

## 仍待确认

未逐项验证 ZIP 导入资源限制、所有 DOM 渲染路径、下载路径、重定向、备份凭据保护、加密与全部消息授权。清单仅声明 www.googleapis.com 主机权限，tabs、unlimitedStorage 及 Drive 元数据权限是否能缩减需结合录音、历史恢复和选目录流程实测。未删权限或改变业务。当前无待批准的大版本升级，替换编码器或变更备份格式需另行决定。建议在隔离浏览器配置中回归登录、录音、剪辑、备份恢复及上传，再决定发布。

## 最终验证

本地 npm run typecheck、npm test（56 个文件、297 项）、npm run build 和 git diff --check 均通过。审核基线为 v1.4.79，修复随 v1.4.80 分发。
