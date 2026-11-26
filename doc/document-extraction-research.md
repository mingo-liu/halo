# Halo 文档解析路线调研

核查日期：2026-11-26。来源限官方文档、项目源码与本仓库；下述建议属于工程判断，未做解析质量、延迟或费用基准测试。

## 建议

Halo 采用混合路线：默认由服务端提取 UTF-8 文本、DOCX 和有文本层的 PDF，缓存结果供模型按需读取；扫描件、图表和复杂排版 PDF 可切换到支持文档或视觉输入的 provider。用户明确要求分析图表、印章、布局时，即使已经提取到文字，也应允许走视觉路线。暂不需要引入重型本地 OCR 或向量数据库。

“上传给模型理解”和“取得可持久化的提取全文”是两个接口目标。原生文件输入可以减少 Halo 对视觉文档的预处理，但不能因此假设 provider 会返回一份完整、稳定的解析文本，替代附件缓存和分段读取。

## 类似产品实际怎么做

| 项目 | 已核实的路线 | 对 Halo 的启示 |
| --- | --- | --- |
| OpenClaw | `pdf` 工具对 Anthropic/Google 传原始 PDF；其他 provider 本地提取文本，逐页少于 200 字符时渲染图片，再交模型。工具输出为分析文本。 | 同一个个人 agent 可以同时维护原生输入和本地提取；这是 OpenClaw 的实现范围，不代表其他 API 不支持 PDF。[官方 PDF 工具文档](https://docs.openclaw.ai/tools/pdf) |
| LibreChat | Upload as Text 对文本、代码、Word、Excel 提取文本；支持的 provider 可直接接收 PDF/图片，否则 PDF 回退提取。内置 `document_parser` 用 pdfjs-dist、mammoth、SheetJS；外部 OCR 可选。 | 默认解析与可选视觉/OCR 可以并存。[上传文档](https://www.librechat.ai/docs/features/upload_as_text)、[解析器与 OCR 配置](https://www.librechat.ai/docs/configuration/librechat_yaml/object_structure/ocr) |
| Open WebUI | 普通聊天使用服务端配置的引擎；默认 PDF loader 先转文本，再分块。External loader 接收原始文件 bytes，返回 `page_content` 和 metadata，可逐页返回多个 Document。 | “服务端负责”也可以是服务端编排独立解析器。临时聊天另有浏览器本地提取 PDF/DOCX、只把文本发给后端的路线；其 PDF 提取不做 OCR。[文档提取](https://docs.openwebui.com/features/chat-conversations/rag/document-extraction/)、[External loader 协议](https://docs.openwebui.com/features/chat-conversations/rag/document-extraction/external/) |

OpenClaw 的入口行为有差异：上述描述限 `pdf` 工具；例如 Slack 上传 PDF 会保存为文件上下文，由工具读取，并非自动转视觉输入。[Slack 附件文档](https://docs.openclaw.ai/channels/slack/media)

## Provider 能力与边界

- OpenAI：PDF 输入会把提取文本和各页图片放入模型上下文；非 PDF 文档如 DOCX 只提取文本。这是模型输入处理，不是承诺返回解析全文的独立接口。[File inputs](https://developers.openai.com/api/docs/guides/file-inputs)
- DeepSeek：文档解析支持 `text_recognition` 与 `rich_layout_recognition`；文件上传返回 ID，文档说明当前不支持下载解析结果。若 Halo 需要独立取得文本，官方 OCR 接口会返回分页识别结果，应与文件输入功能分别评估。[文档解析](https://api-docs.deepseek.com/zh-cn/guides/document_parsing/)、[OCR](https://api-docs.deepseek.com/zh-cn/guides/ocr/)

不能从某个产品的模型名称、网页端上传能力或 OpenAI-compatible 标记推断其 API 支持原生文件；必须核实具体 endpoint、模型和消息格式。

## Halo 调研时状态与取舍（实施前）

当前 PDF 用 `pdf-parse.getText()`、DOCX 用 `mammoth.extractRawText()`，没有 OCR；原文件和提取文本均持久化。运行时先给模型约 2,000 字符预览，`read_attachment` 分段返回最多 8,000 字符，图片另行传入模型。现有设计已适合保留可缓存、可跨 provider 使用的提取层。[file-parser.ts](../apps/server/file-parser.ts)、[runtime.ts](../apps/server/runtime.ts)、[tools.ts](../apps/server/tools.ts)、[store.ts](../apps/server/store.ts)

本地提取可复用缓存、控制读取范围，但会遗漏扫描文字、图像和布局；原生/视觉路线可让模型接触页面图像，但增加 provider 耦合，且费用和限制需按实际接口核算。回退到纯文本时应明确告知视觉信息未被读取；文本为空或截断时也应报告，不能静默当成完整文档。

本地提取不等于内容不出网：使用远程模型时，提取文字仍会随上下文发送；原生路线则发送原文件或页面图像。隐私取决于实际发送内容、部署和 provider 政策，不能笼统断言某条路线天然更私密。

本次仅新增调研笔记，没有修改代码或重启服务。

后续已按混合路线接入 `analyze_pdf`：普通文档仍本地提取，缺少文字的 PDF 页面及用户要求分析的图表、布局由供应商处理。具体使用方式和接口要求见 [README](../README.md)。
