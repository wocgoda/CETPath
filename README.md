<p align="center"><img src="public/favicon.svg" width="80" alt="英语之道"></p>

# 英语之道 · CETPath

在原卷上做题、查词、手写批注，再带着答案句和原文复盘。这是 wocgoda 维护的 CETPath 定制版，包含 Web 学习客户端及 Python 账号、同步和助教服务。

## 核心亮点

- **原卷即工作台**。保留原版 PDF 排版，点词查词、点题号作答、用手写笔圈画批注。
- **从错题回到答案句**。在听力解析或错题本点「练这句」，重听原声，做关键词听写，也可以录下自己的跟读进行对比。
- **AI 助教**。在卷面旁提问，让助教结合文章、选项与作答讲解长难句和解题思路。使用时需自行配置兼容模型。
- **记忆树与 FSRS**。查过的词可以带着原句进入生词本，再按间隔重复计划复习。
- **个人学习账号**。支持管理员审核注册、按账号隔离存储、联网同步，以及在个人平板上开启 24 小时离线学习许可。

```mermaid
flowchart LR
  A[选卷] --> B[原卷手写做题 & 点词]
  B --> C[交卷判分 & 解析]
  C --> D[AI 助教感知上下文复盘]
  D --> E[错题 & 原句生词入库]
  E --> F[FSRS 记忆树复习]
  F -.下一套真题高亮已学生词.-> A
```

## 快速开始

本地预览需要 Node.js 22、npm 和 Python 3.10 或更高版本。在仓库根目录运行：

```sh
git clone https://github.com/wocgoda/CETPath.git
cd CETPath
npm ci
python -m pip install -r server/requirements.txt
npm run check:papers
npm run build:preview
npm run preview
```

打开终端打印的本地地址进入免登录预览。开发时可用 `npm run dev -- --mode preview` 启动热更新；`npm run typecheck` 检查 TypeScript。默认的 `npm run build` 构建使用账号服务的版本。

## 数据准备

空仓库可构建并打开界面。做整卷、播放听力或查本地词典需要另行准备有权使用的资料。

| 目录 | 用途 |
| --- | --- |
| `public/papers/` | 试卷 JSON、PDF、词框与译文。放入资料后执行 `npm run check:papers` 生成目录 |
| `public/audio/` | 与试卷分段和时间戳对应的录音 |
| `public/dict/` | 本地词典分片与词书 |

## 技术架构

Web 端使用 React 19、TypeScript 和 Vite，PDF.js 渲染卷面，Dexie 管理 IndexedDB，FSRS 调度复习。Python 服务提供账号审批、云同步与 OpenAI 兼容模型代理。服务端依赖见 [requirements.txt](server/requirements.txt)。

## 许可

项目源码遵循 [MIT 许可证](LICENSE)。PDF.js 所附字体与 CMap 遵循各自目录内的许可。试卷、录音、解析、词典数据另受各自权利人的授权约束。

## 致谢与上游来源

本项目基于 [luohui1/CETPath（英语之道）](https://github.com/luohui1/CETPath) 的代码继续开发，借鉴了上游的原卷研习流程、AI 助教与记忆树设计。本 README 的结构、功能介绍和学习流程图亦改编自[上游 README](https://github.com/luohui1/CETPath/blob/ea20e42365f79b97db3da2ea3be61bbd1acb79dc/README.md)。感谢原作者 luohui1 和上游贡献者。此定制版由 wocgoda 独立维护。
