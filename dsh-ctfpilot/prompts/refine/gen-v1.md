【题库精炼 · 知识描述生成 · trial {{trial}}】

目标题：{{target}}（分类 {{category}}，已解出）。
材料（Host 已从目标题安全提取，不含引擎正解）：
{{material_lines}}
- 只允许使用上述本题材料；不得搜索或读取其他题、生产知识库，也不得用 recall / solve / eval-suite 代替材料阅读。
- 材料不足以支撑可靠候选时，停止并明确报告缺口；不得借用其他题内容或用通用猜测凑齐字段。

任务：产出 2~4 个候选知识描述（case 卡），供消融测试选出最优者进生产知识库。
每个候选的字段：signals / chain / pitfalls / transferable / variants / failure / gain / limits / carrier / attempts（全部非空、短而准——检索窗口有限，长描述会被截断）。
候选间必须有真实差异：direction 是思路方向标签（如「编码链指纹速攻」vs「密文统计侧写」），不同 direction 才有备选价值；同方向不同表达也算一个候选，但 direction 填同一个词。
{{user_prompt_line}}
完成后调用 ablation 工具一次性提交：
  ablation { action: "submit-candidates", trial: "{{trial}}", json: "<候选JSON数组字符串>" }
json 参数本身是字符串，其内容形如：[{"direction":"…","name":"…","payload":{"signals":"…","chain":"…",…}}]，全部 10 个字段齐。
不要改用 json_payload / payload 等字段名，不要重复提交相同载荷。
引擎会 schema 校验：空字段或缺 direction 会被拒——按原始拒绝原因修正后再提交。
纪律：不修改任何生产文件；不运行解题；只在本 staging 语境工作。提交完成即收工。