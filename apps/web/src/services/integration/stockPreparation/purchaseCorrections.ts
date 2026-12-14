export type PurchaseCorrection =
  | 'replace_unanswered' | 'replace_unfinished'
  | 'remove_unanswered' | 'remove_unfinished'
  | 'undo_filter' | 'all_purchases'

// The board has already folded case and stripped terminal punctuation. Match
// whole commands here so that a modifier can never be silently discarded.
export function parsePurchaseCorrection(text: string): PurchaseCorrection | undefined {
  const input = text.replace(/\s+/g, ' ').replace(/ ?[，,] ?/g, ',')
  if (/^(?:撤销|撤回)(?:(?:刚才|刚刚|上次|上一步|上一个|上一次)的?)?筛选(?:条件)?$/.test(input)
    || /^undo (?:the )?(?:last|previous) filter(?: change)?$/.test(input)) return 'undo_filter'

  // Removing a filter is different from removing the matching items.
  if (/^(?:去掉|移除|取消)未回复(?:筛选条件|条件|筛选)$/.test(input)
    || /^remove (?:the )?unanswered filter$/.test(input)) return 'remove_unanswered'
  if (/^(?:去掉|移除|取消)未完成(?:筛选条件|条件|筛选)$/.test(input)
    || /^remove (?:the )?unfinished filter$/.test(input)) return 'remove_unfinished'

  const zh = input.replace(/^(?:我)?(?:刚才|刚刚)?(?:说错了|问错了),?/, '')
  const en = input.replace(/^actually[, ]/, '')
  if (/^(?:改查|改看|查看|查|显示)?(?:全部|所有)外购(?:件|项)$/.test(zh)
    || /^(?:全部|所有)外购(?:件|项)(?:一共|总共)?有(?:多少[条件项]?|几[条件项])$/.test(zh)
    || /^(?:一共|总共)?有(?:多少[条件项]?|几[条件项])外购(?:件|项)$/.test(zh)
    || /^(?:count all (?:purchases|purchased items)|how many (?:purchases|purchased items) are there)$/.test(en)
    || /^(?:(?:show|list)(?: me)? )?all (?:purchases|purchased items)$/.test(en)) return 'all_purchases'

  // A bare “只看” refines the prior selection. Replacing it needs an explicit
  // correction or a clause that discards precisely the opposite condition.
  const chinese = zh.replace(/^(?:改查|改看|改为只看|改成只看)/, '只看')
  const english = en.replace(/^(?:switch to|i meant) /, 'show only ')
  if ((chinese !== input && /^只看(?:还)?(?:未|没(?:有)?)回复的?$/.test(chinese))
    || /^不是未完成,是未回复$/.test(zh)
    || /^只看(?:还)?(?:未|没(?:有)?)回复的?,(?:不管|无论)是否完成$/.test(chinese)
    || /^去掉未完成(?:条件)?,只看(?:未|没(?:有)?)回复的?$/.test(zh)
    || (english !== input && /^show only unanswered purchases$/.test(english))
    || /^show only unanswered purchases[, ]regardless of completion(?: status)?$/.test(english)) {
    return 'replace_unanswered'
  }
  if ((chinese !== input && /^只看(?:还)?(?:未|没(?:有)?)完成的?$/.test(chinese))
    || /^不是未回复,是未完成$/.test(zh)
    || /^只看(?:还)?(?:未|没(?:有)?)完成的?,(?:不管|无论)(?:是否回复|有没有回复)$/.test(chinese)
    || /^去掉未回复(?:条件)?,只看(?:未|没(?:有)?)完成的?$/.test(zh)
    || (english !== input && /^show only unfinished purchases$/.test(english))
    || /^show only unfinished purchases[, ]regardless of reply status$/.test(english)) {
    return 'replace_unfinished'
  }
}
