# 2025-jksn-final 逆向的钥匙——循环 XOR 密钥还原（hex 密文）

- 题型: reverse
- 题目: 逆向的钥匙（2025 第五届极客少年决赛 REVERSE，reverse-1.exe）
- 识别信号: 运行程序打印十六进制串密文（2d2938573e42…）、IDA 里加密函数是简单循环 XOR、密钥以字符串常量出现（KEY0E0E）、密文 hex 且长度 > 密钥
- 核心技术链: IDA 反编译定位加密例程与密钥字符串、XOR 循环解密（c[i] ^ k[i%len(k)])、hex 字符串转字节流
- 失败原因: 把 hex 串当 ASCII 字符逐位 XOR（要先 fromhex 成字节）、密钥取错（题目里的 KEY0E0E vs 程序内实际常量）、忘 XOR 的自逆性质（加密解密同一函数）
- 可迁移模式: 循环 XOR 逆推三板斧：密文 hex→bytes、密钥字符串→bytes、逐位 c^k[i%len]；密文头部已知明文（flag{）时可先 XOR 出前几位密钥再验证全串
- 变体预测: 双重 XOR（不同密钥两轮）、密钥派生（key 由某变量计算）、异或后取反
- 标签: 识别信号=hex密文打印+IDA见XOR循环+字符串密钥；陷阱类型=hex当ASCII+密钥取错；可迁移模式=fromhex+循环异或自逆；变体预测=双重XOR/密钥派生
- 结果: SOLVED（人工复盘学习，来源 mengxiblog.top geekyouth-2025-final）
- flag: flag{reverse_188AuoEyckW}

## 解法

步骤: ①IDA 双击密文串确认 hex 形态，定位 key "KEY0E0E"
步骤: ②c="2d2938573e42203d202b43206f74737d18452a753c282e0e4d"，bytes.fromhex
步骤: ③result = [b ^ k[i%len(k)] for i,b in enumerate(c_bytes)] 得 flag

## 一得

密文是 hex 长串 + 代码是字节级循环异或 = 三行解密脚本题；坑全在「先把 hex 变成字节」这一步的数据形态转换上。
