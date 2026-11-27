// @ts-nocheck
// Stable codes are retained even when their choices leave the current UI.
const REASONS = Object.freeze({
    accuracy:'事实或数据不准确', incomplete:'回答不完整', no_evidence:'缺少依据',
    off_topic:'答非所问', unclear:'表达不清楚', other:'其他',
    reasoning:'推理或结论有误', not_actionable:'方案难以执行', tool_failure:'工具执行失败',
    context_missing:'上下文不足', permission:'权限或流程限制', experience:'耗时或使用体验',
});
const BUSINESS_TAGS = Object.freeze({
    bill:{label:'账单计算',color:'orange'}, budget:{label:'预算',color:'cyan'},
    product:{label:'商品',color:'purple'}, account:{label:'账号',color:'blue'},
    metering:{label:'计量',color:'green'}, capacity:{label:'容量分析',color:'cyan'},
    transparency:{label:'透明化',color:'blue'}, insight:{label:'洞察报告',color:'purple'},
    alarm:{label:'监控告警',color:'red'}, volcano:{label:'火山',color:'orange'},
    cost:{label:'成本分析',color:'red',active:false},
});

export {
  REASONS,
  BUSINESS_TAGS,
};
