# CodeBuddy2API

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

网关维护者平时在电脑管理实例，也会在手机临时排障。两端都需要完成操作。

## Product Purpose

把不同站点的 WorkBuddy / CodeBuddy 订阅接入统一的 OpenAI 兼容和 Anthropic 接口。维护者首先需要判断请求是否异常、定位失败，再决定是否恢复上游账号或调整模型路由。

## Operating Context

管理员在 `/dashboard` 登录。日常操作包括定位失败请求、补充或恢复上游账号、核对模型路由、接入客户端、管理密钥和核算用量。保留现有深链接、查询条件与配置兼容性。

## Capabilities and Constraints

站点、账号、模型路由分别有可用性条件。进程存活、凭证启用、凭证健康和某模型实际可路由不可互相替代。统计注明时间窗口和数据缺口。保留有成本操作、覆盖配置和删除操作的影响说明与确认；不因展示页面而探测上游。

## Evidence on Hand

`docs/fusion-api.md` 描述管理契约，`docs/webui.zh-CN.md` 说明使用方式。`preview/` 用模拟上游和合成账号演示实际管理 API，不能据此推断生产可用性。

## Brand Commitments

采用常规后台布局，参考 Cloudflare Dashboard 和 Vercel 的信息密度与操作层级。浅色主题用浅色侧栏，概览先看全局统计与趋势，再进入异常和账号；常用操作直接可见。

## Product Principles

- 先给可核实的事实与下一步，成本分析保留独立入口。
- 常用目的地直接到达，高风险写入和只读检查有明显区别。
- 不展示真实凭据，不把缺失值误报为零或正常。

## Accessibility & Inclusion

中文和英文；支持键盘、触控、深浅主题和减少动态效果偏好。
