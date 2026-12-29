【题库精炼 · 消融测试 · trial {{trial}} · 变体 {{variant}}（{{role}}）· 第 {{round}}/{{rounds}} 轮】

你运行在标准测试环境（ctf-quick 竞赛节奏）。本会话只做一件事：测量一个知识描述变体对解题的增益。

步骤：
1. 固定本次运行的观测面与检索面（同一 trial 的冻结知识快照 + 本轮独立轨迹库）：
{{env_setup}}
   然后运行 `{{eb}} recall --category {{cat}} --query <从题面提取的信号词> --db "{{kb}}"`
2. 解目标题（不要清除上述环境标记，否则成绩作废）：
   `{{eb}} solve "{{dir_path}}" --mode auto --name {{item}}`
3. 上报（解没解出都要报）：
   ablation { action: "report", trial: "{{trial}}", variant: "{{variant}}", round: {{round}}, item: "{{item}}", correct: <0|1> }

规则：
- correct 只报你的自判；引擎会按台账正解物理复核 flag 并覆盖（虚报直接判 0）。
- 不读 writeup、不搜题解文本；recall 用变体库，不碰生产库。独立 CTFPILOT_DB 保证本轮轨迹不写入生产账本。
- 上述目标题路径是本轮独立干净副本；不得读取原目录或其他轮次的历史 `_ctfpilot_*` 结果。
- Host 硬预算：最多 {{ablation_call_budget}} 次非 report 工具调用；超限由 Host 真实执行物理复核上报并结束，不允许继续探索。
- Host 墙钟上限 {{ablation_wall_seconds}} 秒；单次模型请求最多 {{ablation_max_tokens}} tokens。超时或 turn 无上报结束时会自动物理复核收尾。
- 上报成功后 Host 结束当前 turn，不做其他事。