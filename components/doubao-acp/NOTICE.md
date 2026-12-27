# 来源与许可 / Provenance & License
本复刻项目（`doubao-acp`）是对开源插件 **`@magpie-community/opencode-doubao-work-auth`**
（Magpie 社区插件「豆包工作」）的独立复刻，用于学习其原理并在本机以独立进程运行。

## 上游

- 包名：`@magpie-community/opencode-doubao-work-auth`（version 0.1.22）
- 仓库：https://github.com/magpie-community/plugins ，目录 `packages/doubao-work/`
- 许可：MIT License
- 原始文件（已下载到 `reference/doubao-work-source/`，随本仓库保留以便对照）

## 本复刻的构成

- `src/cdp.mjs`、`src/doubao.mjs`、`src/prompt.mjs`、`src/openai.mjs`、`src/index.mjs`
  —— **移植自上述 MIT 源码**（逐字复制，保留原始注释与版权声明），以保证行为一致。
- `src/server.mjs`、`bin/doubaowork.mjs`、`test/*`、`docs/*`、`README.md`
  —— 本复刻新增：把上游的 Magpie/OpenCode 适配层替换成一个独立的、OpenAI 兼容的 HTTP 服务，
  并补充中文原理文档与测试。

## 声明

- 非官方项目，与字节跳动 / 豆包 / 豆包工作 无关。
- 它像人一样操作你已经登录的豆包工作桌面版；请遵守豆包的用户协议，风险自负。
- 上游代码版权归其作者所有，按 MIT 许可使用。若需再分发，请保留上游 LICENSE 与版权声明。
