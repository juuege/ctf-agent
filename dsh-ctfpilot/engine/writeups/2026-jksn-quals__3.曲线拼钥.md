# 2026-jksn-quals 曲线拼钥——ECDLP 三子群 BSGS + CRT 拼 secret

- 题型: crypto
- 题目: 3.曲线拼钥（2026 第六届极客少年挑战赛 MISC/CRYPTO）
- 识别信号: task.py 给椭圆曲线参数（p,a,b）+ 多个不同阶的子群生成元 G1..G3 与对应 Q=k*Gi、secret 派生 AES-CBC 密钥（SHA256(secret)[:16]）、output.txt 含 iv+ciphertext、subgroup_orders 明示三个小阶子群（67121221 等 ~2^26 量级）
- 核心技术链: BSGS 小步大步逐子群解 ECDLP（每群阶 ~2^26 可秒解）、CRT 中国剩余定理拼出完整 secret、sha256(str(secret))[:16] 派生 AES-CBC 密钥解密
- 失败原因: 想直接在整条曲线上解 ECDLP（复合阶太大无解）——必须意识到三个子群分别小、CRT 组合；BSGS 撞内存上限（baby 表用 dict 存点对）
- 可迁移模式: 「同一 secret 投到多个小阶子群」= CRT 拼装攻击面；子群阶 ~2^25~2^30 时 BSGS 单群秒级；密钥派生函数无盐无 KDF 时 secret 直接反推
- 变体预测: 子群阶乘积不互素（CRT 需处理 gcd）、Pollard rho 替代 BSGS、secret 藏在多轮交互
- 标签: 识别信号=多个小阶子群生成元+Q=kG+SHA256派生AES；陷阱类型=整曲线解DLP；可迁移模式=BSGS逐群+CRT拼装；变体预测=阶不互素/Pollard rho
- 结果: SOLVED（人工复盘学习，来源 mengxiblog.top geekyouth-2026-qual）
- flag: flag:ECDLP_CRT_Subgr0up_R4c3:

## 解法

步骤: ①对每个子群跑 BSGS：m=ceil(sqrt(n))，baby 表存 j*G，giant 步进 Q + (n-m)*G，得 r_i = k mod n_i
步骤: ②crt([r1,r2,r3], [n1,n2,n3]) 还原完整 secret
步骤: ③key = sha256(str(secret))[:16]，AES.new(key, CBC, iv).decrypt(ciphertext) 去 padding

## 一得

明示 subgroup_orders 的题等于把「分而治之」写在脸上——三个 2^26 的 BSGS 远比一个 2^78 的 DLP 可解，CRT 收尾。
