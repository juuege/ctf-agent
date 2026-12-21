# 数据安全1（2025 陇剑杯决赛）— API 未授权批量遍历泄露取证

- 赛事: 2025-LongjianCup-Finals 数据安全赛道
- 题型: data-sec/api-datasec
- 题目: 敏感数据导出排查——公司 API 未授权被黑客暴力轮询，大量泄漏身份证号/姓名/年龄；从 pcap 还原窃取过程，按窃取时间顺序拼接所有泄漏身份证号取 md5
- 识别信号: 17MB pcapng 单附件、单端口 10000 条 GET /api/v1/user/N、响应 JSON 含 idcard/username/age、API 未授权、暴力轮询、敏感数据导出排查、越权遍历、时间序拼接 md5
- 核心技术链: pcapng linktype 识别（LT=0 NULL 链路 4 字节族头后即 IPv4）、Host:Port 过滤目标 API 流、ID 枚举遍历还原请求序、身份证号批量提取与唯一性校验、四种时间序一致性验证后顺序拼接、md5 摘要
- 失败原因: pcapng linktype=0 按以太网头解析得 0 条流；7890 代理 CONNECT+TLS 流量占大头，易被当成主体
- 可迁移模式: 批量越权/遍历类题先按 Host:Port 过滤目标 API 流，再验唯一性/校验位/四种时间序（首包时间/响应时间/序号/字节序）一致，最后顺序拼接取 md5
- 陷阱类型: NULL 链路 pcapng 解析误用以太网头、代理 CONNECT+TLS 噪音流淹没主体、时间序取错一列全错
- 变体预测: API 响应加密/分页、遍历参数换 uuid、泄露字段换手机号+银行卡
- 适用限制: 纯标准库解析（无 tshark 环境可复用脚本骨架）
- 结果: SOLVED (2025-LongjianCup-Finals 4.数据安全1，引擎盒内约 9 分钟解出，一手复盘；原卡 0.4.6 前误路由 forensics，2026-12-01 按 data-sec/api-datasec 重新归类)
- flag: flag{22f0478916408f8026b4eb61204ab930}

## 归类说明

本题考察主体是「API 未授权 + ID 枚举遍历 + 敏感数据（身份证）批量泄露取证」——接口数据安全攻击面的取证侧实例，与 data-sec/api-datasec 的"批量枚举/爬取检测"卡互为攻防两面。pcap 解析只是载体手段，故从 forensics 迁至 api-datasec。
