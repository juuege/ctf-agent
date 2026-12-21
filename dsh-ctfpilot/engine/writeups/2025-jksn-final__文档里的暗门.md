# 2025-jksn-final 文档里的暗门——WPS RCE 样本分析（docx 插件通道）

- 题型: misc
- 题目: 文档里的暗门（2025 第五届极客少年决赛 MISC，WPS Office <11.1.0.15120 RCE 样本）
- 识别信号: 附件给漏洞 README + 恶意 docx 样本、题面指向 WPS 远程命令执行（CVE 公开）、要求找样本中远程地址与 FLAG
- 核心技术链: docx 即 zip（改后缀解压）、按 README 提示定位 /word/webExtensions/webExtension1.xml 插件文件、wpswe:url 节点提取 C2 地址、codeToRun 参数 Base64 解码
- 失败原因: 分析方向奔二进制样本而非文档结构（这是 Web 插件注入不是宏/Shellcode）、忘了 docx 可解压、CQ 参数直接当 flag 看不懂（需 b64 解码）
- 可迁移模式: Office 系漏洞样本分析先分类型：OLE 宏（.doc 分析 vbaProject）、OOXML 插件（docx→zip→webExtensions/*.xml）、外链模板注入（settings.xml rels）；「正常域名+可解码字符串」组合的 URL 参数永远先试 Base64/hex
- 变体预测: 外链模板注入（relToUrl）、wps weboffice 插件市场通道、OOXML 混淆 XML 实体
- 标签: 识别信号=WPS漏洞题面+README+docx样本；陷阱类型=奔二进制分析+忽略zip结构；可迁移模式=OOXML三层定位+b64参数解码；变体预测=模板注入/插件市场
- 结果: SOLVED（人工复盘学习，来源 mengxiblog.top geekyouth-2025-final）
- flag: FLAG{WPS_RCE_ANALYSIS}

## 解法

步骤: ①docx 后缀改 zip 解压得 OOXML 结构
步骤: ②按 README 提示读 /word/webExtensions/webExtension1.xml
步骤: ③抓 wpswe:url 中 http://clientweb.docer.wps.cn.itsamazingwps.cn/?codeToRun=RkxBR3…==
步骤: ④Base64 解码 codeToRun 得 FLAG

## 一得

OOXML 漏洞样本的元结构是 zip——文档取证第一动作永远是改后缀解压看目录树，「漏洞说明 README 指哪就先看哪」胜过大海捞针。
