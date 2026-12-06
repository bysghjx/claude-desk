// Average output speed over the whole turn (includes waiting, tools and approvals).
export function replySpeed(turn){
  const tokens=turn?.usage?.output,start=turn?.startedAt,end=turn?.finishedAt;
  if(!Number.isFinite(tokens)||tokens<=0||!Number.isFinite(start)||!Number.isFinite(end)||end<=start)return null;
  return tokens/((end-start)/1000);
}

export function contextMeter(usage) {
  const used = Number.isFinite(usage?.usedTokens) && usage.usedTokens >= 0 ? usage.usedTokens : null;
  const limit = Number.isFinite(usage?.contextWindow) && usage.contextWindow > 0 ? usage.contextWindow : null;
  const percent = used !== null && limit !== null ? used / limit * 100 : null;
  const fill = Math.min(100, percent ?? 0);
  const label = percent === null ? '—' : percent > 0 && percent < 1 ? '<1%' : `${Math.floor(fill)}%`;
  const detail = percent === null ? '暂无统计'
    : percent > 0 && percent < 0.01 ? '<0.01%'
    : `${percent.toLocaleString('zh-CN', {maximumFractionDigits: 2})}%`;
  return {used, limit, label, detail, fill};
}
