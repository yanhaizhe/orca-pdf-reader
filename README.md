# PDF Reader & Annotator for Orca

在 Orca 中无缝阅读与批注 `.pdf` 文档的原生插件，兼具**流畅阅读**、**多工具批注**与**跨会话阅读进度自动保持**。

## 核心特性

### 1. 沉浸式 PDF 阅读（离线内置 CJK 引擎）
- **默认打开 `.pdf`**：在 Orca 文件树中点击任意 `.pdf` 文件即刻打开，基于虚拟化页面按需渲染，百页论文与电子书秒开。
- **高清文字层与全文搜索**：支持划词复制、`Cmd/Ctrl + F` 全文关键词高亮检索与上下跳转。
- **目录大纲与多种视图**：内置 PDF 章节目录树跳转，支持「适应页宽 / 适应整页 / 自定义百分比 / `Cmd/Ctrl` + 滚轮缩放」、顺时针旋转，以及**原色白底 / 护眼羊皮纸 / 深色反色**三种阅读主题。

### 2. 六合一多色批注与撤销重做
- **划词快捷批注栏**：在默认选择模式下划选文字，自动弹出悬浮工具条，一键添加五色**高亮**、**下划线**、**删除线**或直接附加文字批注。
- **连续批注工具**：支持切换「高亮 (`H`) / 下划线 (`U`) / 删除线 (`S`) / 便签 (`N`) / 区域框选 (`R`，适合图表、公式与扫描版 PDF) / 自由手绘画笔 (`P`)」，并支持 `Cmd/Ctrl + Z` / `Cmd/Ctrl + Shift + Z` 多步撤销重做。
- **无损保存与原生 PDF 写回**：
  - 所有批注与书签默认实时保存在插件私有存储（`orca.storage`）中，**不会弄脏 Git 工作区原文件**；
  - 点击右上角 **「导出 / 写回」** 可随时将全部批注按 ISO 32000 `/Annots` 标准**幂等写回当前 PDF 标签页**（兼容 macOS 预览、Adobe Acrobat、Chrome 与 Zotero），或另存为带批注 PDF、导出结构化 **Markdown 阅读笔记** 及 `.annotations.json` 备份。

### 3. 自动保持阅读进度与右侧书架联动
- **像素级进度恢复**：实时记录当前页码、页内精确滚动比例（`scrollRatio`）、最远阅读页、缩放模式、阅读主题与有效阅读时长；重新打开 PDF 时自动回到上次读到的段落。
- **右侧「PDF 书架与笔记」面板**：汇总所有在读 PDF 进度条、扫描当前工作区内的 `.pdf` 文件一键续读，并可跨文档搜索所有批注摘录、一键跳转定位到对应页面与高亮位置。
- **底部状态栏续读**：实时展示最近阅读文档的页码与百分比进度，点击即可一键续读（或运行命令 `PDF Reader: 继续阅读上次的 PDF`）。

## 安装方式

1. **Orca 插件市场**：打开 Orca `Settings → Plugins`，在 **Community** 目录搜索 `PDF Reader & Annotator`（ID：`yanhaizhe.pdf-reader`）安装并授权启用。
2. **CLI 直接安装**：
   ```bash
   orca plugin install https://github.com/yanhaizhe/orca-pdf-reader.git --approve
   ```

## 开发与校验

```bash
# 校验插件清单与权限声明
orca plugin validate . --json

# 静态检查自定义编辑器并渲染校验右侧组件面板各场景
orca plugin check . --json

# 运行自动化单元测试（Worker / Panel / PDF 原生批注写回与编辑器同步）
orca plugin test . --json

# TypeScript 严格类型检查
npx -p typescript tsc -p .

# 在 Orca 中以开发模式加载体验
orca plugin dev watch .
```
