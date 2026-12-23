# WebHelm — 使命必达的浏览器自动化

[English](README.md) | 简体中文 | [官网](https://webhelm.qili2.com/zh/)

**你浏览，Agent 完成任务。**

**使命优先 · Agent 优先 · 人始终掌控**

WebHelm 的核心目标不是让 AI 学会操作浏览器，而是让 AI Agent 完成用户交付的任务。自愈、并行执行、人机协作和人工控制等能力，都围绕这一目标设计。

![WebHelm 产品价值结构：自愈、用户体验和开放生态](docs/images/product-value.zh-CN.svg)

*100% 任务完成率是我们的设计目标，并非实测成功率或承诺。*

## 使命优先：为完成任务而生

执行路径可以改变，任务目标始终不变。

![任务恢复闭环：准备、执行、验证、恢复或报告阻塞](docs/images/mission-recovery.zh-CN.svg)

- **Keep Alive（保持在线）**：让支持的网站保持就绪，及时发现登录问题。
- **可编程操作与可扩展 Helpers**：让 Agent 灵活适应不同的网页与任务。
- **Actions 市场**：复用网站专属工作流，无需每次从头实现。
- **HealAgent（自愈 Agent）**：在原浏览器 Session 中诊断并恢复受支持的 Action 故障，再验证执行结果。

在 Chrome 工具栏启用 **Keep Alive Sites**，并在 **Advance → Setup** 中配置可信的 HealAgent。

## Agent 优先：让 Agent 自主工作

- **互不打扰**：正常执行期间，Agent 在专属标签页中工作，不抢占用户的浏览焦点。
- **并行执行**：多个 Agent 可在各自独立的浏览器 Session 中同时工作。
- **不绑定特定 Agent**：通过代码、Helpers 和 Actions 扩展兼容 Agent 的能力。

## 人始终掌控：协作完成任务

自主执行并不意味着排除用户。遇到需要判断、登录、授权或审核的任务，用户可以随时参与。

- **Human-in-the-loop（人在回路）**：查看进度、响应协助请求、介入或停止任务。
- **Design Mode（协作模式）**：在 ChatGPT 对话的同时，与 Agent 操作同一个真实网站。

可以独立工作时互不打扰，需要协作时共同完成任务。

## Actions 市场

在 **Advance → Actions** 中安装官方、社区或本地 Actions。启用 **Help improve Actions** 后，HealAgent 可保存修复建议供审核，并向维护者分享过滤后的官方 Action 反馈，帮助后续任务更顺利地完成。

![Actions 市场闭环：安装、执行、恢复、提出修复建议、审核和改进](docs/images/marketplace-loop.zh-CN.svg)

[安装官方 Actions](https://github.com/lalalic/webhelm/releases/tag/official-actions-current) · [开发自己的 Actions](docs/local-actions.md)

Official Actions 通过签名的单文件编译包分发；Runtime、Action SDK 和 Local Actions 开发接口仍保持开源。

## 快速开始

告诉你的 Agent：

> 安装 [WebHelm Skill](https://github.com/lalalic/webhelm/tree/main/skills/webhelm)，然后执行 setup，并验证 WebHelm 可以正常使用。

然后交给它一个任务：

> 使用 WebHelm 帮我研究这个主题，在我继续浏览网页的同时完成调研，并总结结果。

WebHelm 使用设备已有的 Node.js（支持 SQLite）、Google Chrome、Git 和 npm，无需 WebHelm 原生可执行文件或编译工具链。Windows 安装及完整生产环境对齐仍在验证中。

通过 Agent 的 Skill 安装功能安装 WebHelm Skill，然后在已安装的 Skill 目录中执行：

```sh
sh scripts/install-global-cli.sh
export PATH="$HOME/.local/bin:$PATH"
webhelm setup
webhelm status
```

Setup 从公开的 `webhelm` npm 包自动安装 Node.js Runtime，无需手动克隆仓库。首次安装后，在 WebHelm Chrome Profile 中登录需要使用的网站。

每个安装赠送 1000 点数，付费 Action 仅在成功时扣费。充值比例为 1 美元兑 100 点数，正式支付服务验证完成后开放充值。

通过 **Advance → Sponsor（赞助）** 配置广告图片及投放计划。Idle 页面仅展示广告或默认宣传图与使用统计。

### 多个 Chrome Profile

当前 Chrome 始终是默认 Profile。需要隔离其他账号时，由用户在任意 WebHelm 扩展的 **Advance → Profiles** 页面创建：

```sh
webhelm profile list
webhelm session start --profile work
```

创建后立即启动 Chrome 和 Runtime。空闲的非默认 Profile 可在 Advance → Profiles 重命名，Chrome 重启并保留数据。端口自动管理，各自保留登录状态，共享 Actions 和钱包。Group 名称为 `WebHelm - NAME`，默认仍为 `WebHelm`。本地用量按 Profile 区分，上传按 Installation ID 汇总。后续操作同一 Session 时继续指定 `--profile work`。共享资源维护目前需要先用 `webhelm profile stop work` 停止空闲的非默认 Runtime，Chrome 窗口保持打开。需要永久删除非默认 Profile 时，在任意 WebHelm 扩展的 Advance → Profiles 页面选择 **删除 Profile**，仅在 Session 和 Queue 均空闲时允许操作。默认 Profile 不提供删除入口。

## 信任与使用边界

自愈依赖受支持的 Actions、已配置的 Provider 以及可靠的结果验证。登录和授权要求仍然适用；Keep Alive 无法保证网站始终处于登录状态。修复建议必须经过审核才能应用或发布。并发能力受可用容量及网站限制影响。Design Mode 需要兼容的 Chrome Split View 和正在使用的 ChatGPT 对话。

浏览器 Session 在本地运行。有限的假名化 Action 和广告展示统计自动上报。官方 Actions 可以免费安装，部分 Actions 和第三方服务可能产生费用。请仅安装可信的 Actions 和 Provider。

[隐私政策](PRIVACY.md) · [WebHelm Skill](skills/webhelm/SKILL.md) · [版本发布](https://github.com/lalalic/webhelm/releases) · [问题反馈](https://github.com/lalalic/webhelm/issues) · [开发者参考](docs/nodejs-parity.md) · [Browser Helpers](docs/browser-helpers.md) · [Action 契约](docs/action-contract.md)
