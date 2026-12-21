# 2025-jksn-final SVG的秘密——libxml XXE 读文件

- 题型: web
- 题目: SVG的秘密（2025 第五届极客少年决赛 WEB，generate_svg.php XXE）
- 识别信号: 在线 SVG 图标生成器、前端把用户输入直接拼进 XML 模板（<svg-request><width>…</width><text>${text}</text>）POST 到 generate_svg.php、后端用 libxml 解析 XML、题目要求读取 /tmp/flag 或 /flag
- 核心技术链: XML 外部实体注入（DOCTYPE 声明 ENTITY + SYSTEM file://）、libxml 默认外部实体加载、实体引用放 text 元素回显
- 失败原因: 只关注 SVG 内容注入没意识到是 XML 解析层漏洞、payload 放在 width/height 之外位置没回显、Content-Type 忘用 application/xml
- 可迁移模式: 「用户输入进 XML 文档」三问：能否声明外部实体（DOCTYPE 不过滤）→实体能否回显（响应含实体引用处）→能否 OOB（file 协议不通时 http 带出）；libxml 场景 file:// 与 php://filter 伪协议读文件
- 变体预测: XXE blind（无回显走 OOB DNS）、SSRF 跳板（SYSTEM http://内网）、SVG 直接上传场景（image/svg+xml 本身是 XML）
- 标签: 识别信号=XML模板拼接+libxml后端+读文件要求；陷阱类型=只当SVG注入+回显位选错；可迁移模式=XXE三问+php://filter；变体预测=blind OOB/SSRF
- 结果: SOLVED（人工复盘学习，来源 mengxiblog.top geekyouth-2025-final）
- flag: （决赛环境已下线，payload 复现如下）

## 解法

步骤: ①POST application/xml 到 generate_svg.php，body 换成带 DOCTYPE 的 XXE payload
步骤: ②<!DOCTYPE svg-request [ <!ENTITY flag SYSTEM "file:///flag"> ]>
步骤: ③<text>&flag;</text> 实体引用触发文件读取并随 SVG 回显

## 一得

XML 是 XML——SVG 生成器、SOAP、RSS、sitemap、文档解析器，只要输入进 XML 解析器（libxml/lxml/DocumentBuilder），XXE 体检先行。
