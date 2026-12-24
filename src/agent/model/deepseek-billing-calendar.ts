/**
 * Pricing: https://api-docs.deepseek.com/zh-cn/quick_start/pricing
 * 2026 calendar: https://www.gov.cn/zhengce/content/202511/content_7047090.htm
 * 2027 calendar: 国办发明电〔2026〕10号 (2026-11-05)
 * Weekends stay off-peak even on an adjusted working day: the price rule says
 * Monday-Friday, excluding public holidays, rather than the workday calendar.
 * Unknown years fail closed; do not silently extrapolate lunar holidays.
 */
const HOLIDAYS_BY_YEAR: Readonly<Record<number, readonly (readonly [string, string])[]>> = Object.freeze({
  2026: Object.freeze([
    ['01-01', '01-03'] as const, ['02-15', '02-23'] as const, ['04-04', '04-06'] as const,
    ['05-01', '05-05'] as const, ['06-19', '06-21'] as const, ['09-25', '09-27'] as const, ['10-01', '10-07'] as const
  ]),
  2027: Object.freeze([
    ['01-01', '01-03'] as const, ['02-05', '02-13'] as const, ['04-03', '04-05'] as const,
    ['05-01', '05-05'] as const, ['06-09', '06-09'] as const, ['09-15', '09-15'] as const, ['10-01', '10-07'] as const
  ])
})

export function deepSeekBillingPeriod (instant: Date): 'peak' | 'offpeak' | undefined {
  if (!Number.isFinite(instant.getTime())) throw new TypeError('billing instant is invalid')
  const beijing = new Date(instant.getTime() + 8 * 3_600_000)
  const holidays = HOLIDAYS_BY_YEAR[beijing.getUTCFullYear()]
  if (holidays === undefined) return undefined
  const day = beijing.getUTCDay()
  const date = beijing.toISOString().slice(5, 10)
  const holiday = holidays.some(([start, end]) => date >= start && date <= end)
  const minutes = beijing.getUTCHours() * 60 + beijing.getUTCMinutes()
  return day >= 1 && day <= 5 && !holiday &&
    ((minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60))
    ? 'peak' : 'offpeak'
}
