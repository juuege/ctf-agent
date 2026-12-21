# 数据安全2（2025 陇剑杯决赛）— SMTP 批量外发凭证提取取证

- 赛事: 2025-LongjianCup-Finals 数据安全赛道
- 题型: data-sec/data-leak-dlp
- 题目: 37MB pcapng 内 10000 封 SMTP 模板邮件批量外发用户标识与登录凭证——从泄露通道批量提取 (用户标识, 登录凭证)，按时间序拼接取 md5 链
- 识别信号: 37MB pcapng 单附件、SMTP 10000 封 125–231 字节模板邮件、4 种 Subject（System Notification/New Account Details/Login Information/Your Access Credentials）、批量提取标识与凭证、7890 代理噪音、ECAgent 心跳
- 核心技术链: 纯标准库 pcapng 解析（LT=0 NULL 链路）、TCP 按 (sport,dport) 分流重组 c2s、SMTP 邮件切分（\r\nDATA\r\n…\r\n.\r\n）、EPB (tsh<<32)|tsl 首包时间排序、4 种模板行级正则提取、各自顺序拼接 md5、md5(md5_uid+md5_pwd) 链式摘要
- 失败原因: 海量噪音诱导找"离群单封"；同 Subject 不同正文格式变体需分别适配
- 可迁移模式: 批量统计/提取类流量题先读赛事 README 拿拼接与哈希规则再写提取器；邮件流按 DATA 边界切分后以首包时间稳定排序
- 陷阱类型: 噪音流量诱导关注离群个体、模板变体遗漏、时间序取错列
- 变体预测: 凭证藏在编码体（b64/hex）或换 POP3/IMAP 通道、要求去重排序
- 适用限制: 合成赛题数据；标准库解析骨架可复用
- 结果: NOT SOLVED (做题行未解出；本卡为公开题解学习复盘，原卡 0.4.6 前误路由 forensics，2026-12-01 按 data-sec/data-leak-dlp 重新归类)

## 归类说明

本题考察主体是「邮件通道批量外发敏感凭证的泄露取证」——数据泄露防护（DLP）场景中典型的外发通道排查实例，与 data-sec/data-leak-dlp 的"泄露通道与外发行为"卡同域。pcap/SMTP 解析是载体手段，故从 forensics 迁至 data-leak-dlp。
