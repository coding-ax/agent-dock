import { bi, getCurrentLocale } from './i18n';

/**
 * 「友好的周期」↔ cron / 固定间隔。表单里只让用户点选，cron 由这里生成；反向解析用于列表里的人话描述。
 * 只覆盖常见形态，其余表达式走「自定义 cron」，合法性仍由服务端 croner 判定。
 */

export type RecurrenceKind = 'daily' | 'weekdays' | 'weekly' | 'hourly' | 'interval' | 'custom';

export type Recurrence = {
  kind: RecurrenceKind;
  /** HH:mm；daily / weekdays / weekly 使用。 */
  time: string;
  /** 0=周日 … 6=周六；weekly 使用，可多选。 */
  weekdays: number[];
  /** 整点后第几分钟；hourly 使用。 */
  minute: number;
  /** 每隔多久；interval 使用，数值 + 单位。服务端按分钟存。 */
  every: number;
  everyUnit: IntervalUnit;
  /** kind=custom 时的原始表达式。 */
  cron: string;
};

const RECURRENCE_KINDS_RAW: Array<{ kind: RecurrenceKind; label: string; labelEn: string }> = [
  { kind: 'daily', label: '每天', labelEn: 'Daily' },
  { kind: 'weekdays', label: '工作日', labelEn: 'Weekdays' },
  { kind: 'weekly', label: '每周', labelEn: 'Weekly' },
  { kind: 'hourly', label: '每小时', labelEn: 'Hourly' },
  { kind: 'interval', label: '固定间隔', labelEn: 'Interval' },
  { kind: 'custom', label: '自定义', labelEn: 'Custom' }
];
export const recurrenceKinds: Array<{ kind: RecurrenceKind; label: string }> = RECURRENCE_KINDS_RAW.map(item => ({
  kind: item.kind,
  get label() { return bi(item.label, item.labelEn); }
}));

const WEEKDAYS_ZH = ['日', '一', '二', '三', '四', '五', '六'];
const WEEKDAYS_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const weekdayLabels: string[] = new Proxy(WEEKDAYS_ZH, {
  get(_target, prop) {
    const arr = getCurrentLocale() === 'en-US' ? WEEKDAYS_EN : WEEKDAYS_ZH;
    return Reflect.get(arr, prop);
  }
});
/** 周一在前：中文习惯。 */
export const weekdayOrder = [1, 2, 3, 4, 5, 6, 0];
export type IntervalUnit = 'minute' | 'hour' | 'day';
const INTERVAL_UNITS_RAW: Array<{ unit: IntervalUnit; label: string; labelEn: string; minutes: number }> = [
  { unit: 'minute', label: '分钟', labelEn: 'min', minutes: 1 },
  { unit: 'hour', label: '小时', labelEn: 'hr', minutes: 60 },
  { unit: 'day', label: '天', labelEn: 'day', minutes: 1440 }
];
export const intervalUnits: Array<{ unit: IntervalUnit; label: string; minutes: number }> = INTERVAL_UNITS_RAW.map(item => ({
  unit: item.unit,
  minutes: item.minutes,
  get label() { return bi(item.label, item.labelEn); }
}));
/** 与服务端 MIN/MAX_INTERVAL_MINUTES 一致。 */
export const MAX_INTERVAL_MINUTES = 30 * 24 * 60;

export const defaultRecurrence: Recurrence = { kind: 'daily', time: '09:00', weekdays: [1], minute: 0, every: 30, everyUnit: 'minute', cron: '0 9 * * *' };

export type Trigger = { cron: string; intervalMinutes?: undefined } | { intervalMinutes: number; cron?: undefined };

const pad = (n: number) => String(n).padStart(2, '0');

function parseTime(time: string): { hour: number; minute: number } | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!match) return undefined;
  const hour = Number(match[1]); const minute = Number(match[2]);
  return hour < 24 && minute < 60 ? { hour, minute } : undefined;
}

/**
 * 生成触发规则；输入不完整时返回 error，不生成半截表达式。
 * 「每隔一段时间」不走 cron：`*\/7` 在整点处会变成 4 分钟，90 分钟写不出来；服务端按固定间隔排。
 */
export function recurrenceToTrigger(value: Recurrence): { trigger?: Trigger; error?: string } {
  if (value.kind === 'interval') {
    const minutes = intervalMinutes(value);
    if (!minutes) return { error: bi('间隔需要是大于 0 的整数。', 'Interval must be a positive integer.') };
    if (minutes > MAX_INTERVAL_MINUTES) return { error: bi('间隔最长 30 天；更长的用自定义 cron 或单次。', 'Interval cannot exceed 30 days; use custom cron or one-time instead.') };
    return { trigger: { intervalMinutes: minutes } };
  }
  const built = recurrenceToCron(value);
  return built.cron ? { trigger: { cron: built.cron } } : { error: built.error ?? bi('周期未填完整。', 'Incomplete schedule recurrence.') };
}

export function intervalMinutes(value: Pick<Recurrence, 'every' | 'everyUnit'>): number | undefined {
  const factor = intervalUnits.find(item => item.unit === value.everyUnit)?.minutes ?? 1;
  return Number.isInteger(value.every) && value.every > 0 ? value.every * factor : undefined;
}

/** 间隔的人话：能整除就用大单位。 */
export function describeInterval(minutes: number): string {
  if (minutes % 1440 === 0) return bi(`每 ${minutes / 1440} 天`, `Every ${minutes / 1440}d`);
  if (minutes % 60 === 0) return bi(`每 ${minutes / 60} 小时`, `Every ${minutes / 60}h`);
  return minutes > 60
    ? bi(`每 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`, `Every ${Math.floor(minutes / 60)}h ${minutes % 60}m`)
    : bi(`每 ${minutes} 分钟`, `Every ${minutes}m`);
}

/** 固定间隔的预览：注册时从现在起算。 */
export function nextIntervalRuns(minutes: number, from: Date, count = 3): Date[] {
  return Array.from({ length: count }, (_, index) => new Date(from.getTime() + (index + 1) * minutes * 60_000));
}

/** 生成 cron；输入不完整时返回 error，不生成半截表达式。interval 不在这里处理。 */
export function recurrenceToCron(value: Recurrence): { cron?: string; error?: string } {
  if (value.kind === 'custom') {
    const cron = value.cron.trim().replace(/\s+/g, ' ');
    const parts = cron ? cron.split(' ').length : 0;
    return parts >= 5 && parts <= 7 ? { cron } : { error: bi('自定义 cron 需要 5 段，例如「0 9 * * 1-5」。', 'Custom cron needs 5 fields, e.g., "0 9 * * 1-5".') };
  }
  if (value.kind === 'hourly') {
    return Number.isInteger(value.minute) && value.minute >= 0 && value.minute < 60 ? { cron: `${value.minute} * * * *` } : { error: bi('分钟需要在 0–59 之间。', 'Minute must be between 0 and 59.') };
  }
  if (value.kind === 'interval') return { error: bi('固定间隔不生成 cron。', 'Fixed intervals do not generate cron expressions.') };
  const time = parseTime(value.time);
  if (!time) return { error: bi('请选择触发时间。', 'Please choose a trigger time.') };
  const head = `${time.minute} ${time.hour}`;
  if (value.kind === 'daily') return { cron: `${head} * * *` };
  if (value.kind === 'weekdays') return { cron: `${head} * * 1-5` };
  const days = [...new Set(value.weekdays)].filter(day => day >= 0 && day <= 6).sort((a, b) => a - b);
  return days.length ? { cron: `${head} * * ${days.join(',')}` } : { error: bi('至少选一天。', 'Select at least one day.') };
}

/** 反向解析成人话；识别不了就原样显示 cron。 */
export function describeCron(cron: string): string {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return `cron ${cron}`;
  const [minute, hour, dom, month, dow] = parts as [string, string, string, string, string];
  const fixedMinute = /^\d{1,2}$/.test(minute) ? Number(minute) : undefined;
  const fixedHour = /^\d{1,2}$/.test(hour) ? Number(hour) : undefined;
  if (dom !== '*' || month !== '*') return `cron ${cron}`;
  const interval = /^\*\/(\d+)$/.exec(minute);
  if (interval && hour === '*' && dow === '*') return bi(`每 ${interval[1]} 分钟`, `Every ${interval[1]}m`);
  if (fixedMinute !== undefined && hour === '*' && dow === '*') return fixedMinute === 0 ? bi('每小时整点', 'Hourly on the hour') : bi(`每小时第 ${fixedMinute} 分`, `Hourly at :${pad(fixedMinute)}`);
  if (fixedMinute === undefined || fixedHour === undefined) return `cron ${cron}`;
  const at = `${pad(fixedHour)}:${pad(fixedMinute)}`;
  if (dow === '*') return bi(`每天 ${at}`, `Daily at ${at}`);
  if (dow === '1-5') return bi(`工作日 ${at}`, `Weekdays at ${at}`);
  if (/^[0-7](,[0-7])*$/.test(dow)) {
    const days = [...new Set(dow.split(',').map(day => Number(day) % 7))];
    return bi(
      `每周${weekdayOrder.filter(day => days.includes(day)).map(day => WEEKDAYS_ZH[day]).join('、')} ${at}`,
      `Weekly ${weekdayOrder.filter(day => days.includes(day)).map(day => WEEKDAYS_EN[day]).join(', ')} ${at}`
    );
  }
  return `cron ${cron}`;
}

export interface NaturalCronDescription {
  summary: string;
  raw: string;
  translated: boolean;
}

const CRON_ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *'
};

const EN_MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function parseIntList(raw: string, min: number, max: number): number[] | undefined {
  const parts = raw.split(',');
  if (!parts.length) return undefined;
  const values: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,2}$/.test(part)) return undefined;
    const num = Number(part);
    if (num < min || num > max) return undefined;
    values.push(num);
  }
  return [...new Set(values)];
}

function formatDayOfWeekScope(dow: string): { text: string; isDaily: boolean } | undefined {
  if (dow === '*') return { text: bi('每天', 'Daily'), isDaily: true };
  if (dow === '1-5') return { text: bi('工作日', 'Weekdays'), isDaily: false };
  const normalized = dow.replace(/(^|,|-)7(?=$|,|-)/g, '$10');
  const list = parseIntList(normalized, 0, 6);
  if (list) {
    const sorted = weekdayOrder.filter(day => list.includes(day));
    if (sorted.length === 7) return { text: bi('每天', 'Daily'), isDaily: true };
    if (sorted.length === 2 && sorted[0] === 6 && sorted[1] === 0) return { text: bi('每周末', 'Weekends'), isDaily: false };
    if (sorted.length === 1) {
      const d = sorted[0]!;
      return { text: bi(`每周${WEEKDAYS_ZH[d]}`, `Every ${WEEKDAYS_EN[d]}`), isDaily: false };
    }
    return {
      text: bi(
        `每周${sorted.map(day => WEEKDAYS_ZH[day]).join('、')}`,
        `Weekly ${sorted.map(day => WEEKDAYS_EN[day]).join(', ')}`
      ),
      isDaily: false
    };
  }
  const range = /^([0-6])-([0-6])$/.exec(normalized);
  if (range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (start === 6 && end === 0) return { text: bi('每周末', 'Weekends'), isDaily: false };
    if (start < end) {
      return {
        text: bi(
          `每周${WEEKDAYS_ZH[start]}至周${WEEKDAYS_ZH[end]}`,
          `${WEEKDAYS_EN[start]}–${WEEKDAYS_EN[end]}`
        ),
        isDaily: false
      };
    }
  }
  return undefined;
}

type TimePatternResult =
  | { kind: 'exact'; text: string }
  | { kind: 'interval' | 'hourly' | 'hourly_step' | 'hourly_range' | 'window_interval'; text: string };

function formatTimePattern(minute: string, hour: string): TimePatternResult | undefined {
  const fixedMinute = /^\d{1,2}$/.test(minute) ? Number(minute) : undefined;
  const validMinute = fixedMinute !== undefined && fixedMinute >= 0 && fixedMinute <= 59 ? fixedMinute : undefined;
  const fixedHour = /^\d{1,2}$/.test(hour) ? Number(hour) : undefined;
  const validHour = fixedHour !== undefined && fixedHour >= 0 && fixedHour <= 23 ? fixedHour : undefined;

  if (validMinute !== undefined && validHour !== undefined) {
    return { kind: 'exact', text: `${pad(validHour)}:${pad(validMinute)}` };
  }

  if (validMinute !== undefined) {
    const hours = parseIntList(hour, 0, 23);
    if (hours && hours.length > 1 && hours.length <= 6) {
      const sorted = [...hours].sort((a, b) => a - b);
      const times = sorted.map(h => `${pad(h)}:${pad(validMinute)}`);
      return { kind: 'exact', text: bi(times.join('、'), times.join(', ')) };
    }
  }

  if (validHour !== undefined) {
    const minutes = parseIntList(minute, 0, 59);
    if (minutes && minutes.length > 1 && minutes.length <= 6) {
      const sorted = [...minutes].sort((a, b) => a - b);
      const times = sorted.map(m => `${pad(validHour)}:${pad(m)}`);
      return { kind: 'exact', text: bi(times.join('、'), times.join(', ')) };
    }
  }

  const minStep = /^\*\/(\d+)$/.exec(minute);
  if (minStep) {
    const step = Number(minStep[1]);
    if (step >= 1 && step <= 59) {
      if (hour === '*') {
        return { kind: 'interval', text: bi(`每 ${step} 分钟`, `Every ${step}m`) };
      }
      const hourRange = /^(\d{1,2})-(\d{1,2})$/.exec(hour);
      if (hourRange) {
        const start = Number(hourRange[1]);
        const end = Number(hourRange[2]);
        if (start <= end && end <= 23) {
          return {
            kind: 'window_interval',
            text: bi(`${pad(start)}:00–${pad(end)}:59 每 ${step} 分钟`, `every ${step}m (${pad(start)}:00–${pad(end)}:59)`)
          };
        }
      }
    }
  }

  if (validMinute !== undefined) {
    if (hour === '*') {
      return {
        kind: 'hourly',
        text: validMinute === 0 ? bi('每小时整点', 'Hourly on the hour') : bi(`每小时第 ${validMinute} 分`, `Hourly at :${pad(validMinute)}`)
      };
    }
    const hourStep = /^\*\/(\d+)$/.exec(hour);
    if (hourStep) {
      const step = Number(hourStep[1]);
      if (step >= 1 && step <= 23) {
        return {
          kind: 'hourly_step',
          text: validMinute === 0
            ? bi(`每 ${step} 小时整点`, `Every ${step}h on the hour`)
            : bi(`每 ${step} 小时第 ${validMinute} 分`, `Every ${step}h at :${pad(validMinute)}`)
        };
      }
    }
    const hourRange = /^(\d{1,2})-(\d{1,2})(?:\/(\d+))?$/.exec(hour);
    if (hourRange) {
      const start = Number(hourRange[1]);
      const end = Number(hourRange[2]);
      const step = hourRange[3] ? Number(hourRange[3]) : 1;
      if (start < end && end <= 23 && step >= 1) {
        const span = `${pad(start)}:${pad(validMinute)}–${pad(end)}:${pad(validMinute)}`;
        return {
          kind: 'hourly_range',
          text: step > 1
            ? bi(`${span} 每 ${step} 小时`, `every ${step}h (${span})`)
            : bi(`${span} 每小时`, `hourly (${span})`)
        };
      }
    }
  }

  return undefined;
}

/**
 * 面向界面可读性的 cron 自然语言翻译器：覆盖常用别名、多时刻、小时步长、
 * 时间窗口频率、工作日/周末、按月与按年表达式；保留原始表达供次级展示与 hover。
 */
export function describeCronNatural(cron: string): NaturalCronDescription {
  const raw = cron.trim().replace(/\s+/g, ' ');
  if (!raw) return { summary: '—', raw: '', translated: false };
  const expanded = CRON_ALIASES[raw.toLowerCase()] ?? raw;
  const parts = expanded.split(' ');

  if (parts.length === 6) {
    const [sec, min, hour, dom, month, dow] = parts as [string, string, string, string, string, string];
    const secStep = /^\*\/(\d+)$/.exec(sec);
    if (secStep && min === '*' && hour === '*' && dom === '*' && month === '*' && dow === '*') {
      return { summary: bi(`每 ${secStep[1]} 秒`, `Every ${secStep[1]}s`), raw, translated: true };
    }
    if (sec === '0') {
      const nested = describeCronNatural([min, hour, dom, month, dow].join(' '));
      return { ...nested, raw };
    }
    return { summary: `cron ${raw}`, raw, translated: false };
  }

  if (parts.length !== 5) return { summary: `cron ${raw}`, raw, translated: false };
  const [minute, hour, dom, month, dow] = parts as [string, string, string, string, string];
  const timePart = formatTimePattern(minute, hour);
  if (!timePart) return { summary: `cron ${raw}`, raw, translated: false };

  if (dom === '*' && month === '*') {
    const scope = formatDayOfWeekScope(dow);
    if (!scope) return { summary: `cron ${raw}`, raw, translated: false };
    if (scope.isDaily && (timePart.kind === 'interval' || timePart.kind === 'hourly' || timePart.kind === 'hourly_step')) {
      return { summary: timePart.text, raw, translated: true };
    }
    if (timePart.kind === 'exact') {
      return { summary: bi(`${scope.text} ${timePart.text}`, `${scope.text} at ${timePart.text}`), raw, translated: true };
    }
    return { summary: bi(`${scope.text} ${timePart.text}`, `${scope.text} · ${timePart.text}`), raw, translated: true };
  }

  if (dow === '*' && month === '*') {
    if (dom.toUpperCase() === 'L') {
      const label = bi('每月最后一天', 'Last day of month');
      return {
        summary: timePart.kind === 'exact' ? bi(`${label} ${timePart.text}`, `${label} at ${timePart.text}`) : bi(`${label} ${timePart.text}`, `${label} · ${timePart.text}`),
        raw,
        translated: true
      };
    }
    const doms = parseIntList(dom, 1, 31);
    if (doms && doms.length <= 6) {
      const sorted = [...doms].sort((a, b) => a - b);
      const label = bi(`每月 ${sorted.join('、')} 日`, `Monthly on day ${sorted.join(', ')}`);
      return {
        summary: timePart.kind === 'exact' ? bi(`${label} ${timePart.text}`, `${label} at ${timePart.text}`) : bi(`${label} ${timePart.text}`, `${label} · ${timePart.text}`),
        raw,
        translated: true
      };
    }
  }

  if (dow === '*') {
    const months = parseIntList(month, 1, 12);
    const doms = parseIntList(dom, 1, 31);
    if (months && months.length <= 6 && doms && doms.length <= 4) {
      const mSorted = [...months].sort((a, b) => a - b);
      const dSorted = [...doms].sort((a, b) => a - b);
      const label = bi(
        `每年 ${mSorted.join('、')} 月 ${dSorted.join('、')} 日`,
        `Yearly ${mSorted.map(m => EN_MONTH_NAMES[m - 1]).join(', ')} ${dSorted.join(', ')}`
      );
      return {
        summary: timePart.kind === 'exact' ? bi(`${label} ${timePart.text}`, `${label} at ${timePart.text}`) : bi(`${label} ${timePart.text}`, `${label} · ${timePart.text}`),
        raw,
        translated: true
      };
    }
  }

  return { summary: `cron ${raw}`, raw, translated: false };
}

/** 单段 cron 字段 → 允许的取值集合；支持 *、*\/n、a、a-b、a-b/n 与逗号列表。解析不了返回 undefined。 */
function cronField(field: string, min: number, max: number): Set<number> | undefined {
  const values = new Set<number>();
  for (const part of field.split(',')) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) return undefined;
    const step = match[4] ? Number(match[4]) : 1;
    const start = match[1] === '*' ? min : Number(match[2]);
    const end = match[1] === '*' ? max : match[3] !== undefined ? Number(match[3]) : match[4] ? max : start;
    if (step < 1 || start < min || end > max || start > end) return undefined;
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
}

/**
 * 预览接下来几次触发时间（本机时区），只用来给用户「心里有数」，以服务端 croner 为准。
 * 逐分钟扫描，最多看 `withinDays` 天；扫不到就返回空数组（例如很稀疏的自定义表达式）。
 */
export function nextCronRuns(cron: string, from: Date, count = 3, withinDays = 14): Date[] {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return [];
  const minutes = cronField(parts[0]!, 0, 59); const hours = cronField(parts[1]!, 0, 23);
  const doms = cronField(parts[2]!, 1, 31); const months = cronField(parts[3]!, 1, 12);
  const dows = cronField(parts[4]!.replace(/(^|,|-)7(?=$|,|-)/g, '$10'), 0, 6);
  if (!minutes || !hours || !doms || !months || !dows) return [];
  // 标准 cron：日和周都受限时满足其一即可。
  const domRestricted = parts[2] !== '*'; const dowRestricted = parts[4] !== '*';
  const cursor = new Date(from); cursor.setSeconds(0, 0); cursor.setMinutes(cursor.getMinutes() + 1);
  const result: Date[] = [];
  for (let i = 0; i < withinDays * 1440 && result.length < count; i++, cursor.setMinutes(cursor.getMinutes() + 1)) {
    if (!minutes.has(cursor.getMinutes()) || !hours.has(cursor.getHours()) || !months.has(cursor.getMonth() + 1)) continue;
    const domOk = doms.has(cursor.getDate()); const dowOk = dows.has(cursor.getDay());
    if (domRestricted && dowRestricted ? domOk || dowOk : domOk && dowOk) result.push(new Date(cursor));
  }
  return result;
}

/** 触发时间的口语化写法：今天/明天/周几 + 时刻，跨年才带年份。 */
export function describeRunTime(at: Date, now: Date): string {
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diff = Math.round((day(at) - day(now)) / 86_400_000);
  if (diff === 0) return bi(`今天 ${time}`, `Today ${time}`);
  if (diff === 1) return bi(`明天 ${time}`, `Tomorrow ${time}`);
  if (diff === 2) return bi(`后天 ${time}`, `${WEEKDAYS_EN[at.getDay()]} ${time}`);
  const dateZh = `${at.getMonth() + 1}月${at.getDate()}日`;
  const dateEn = `${at.getMonth() + 1}/${at.getDate()}`;
  if (diff > 0 && diff < 7) return bi(`周${WEEKDAYS_ZH[at.getDay()]}（${dateZh}）${time}`, `${WEEKDAYS_EN[at.getDay()]} (${dateEn}) ${time}`);
  return bi(
    `${at.getFullYear() === now.getFullYear() ? '' : `${at.getFullYear()}年`}${dateZh} ${time}`,
    `${at.getFullYear() === now.getFullYear() ? '' : `${at.getFullYear()}/`}${dateEn} ${time}`
  );
}

/** 单次任务的快捷时间。返回 datetime-local 需要的本地时间字符串。 */
export function toLocalInput(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function oncePresets(now: Date): Array<{ label: string; value: string }> {
  const at = (days: number, hour: number, minute = 0) => { const date = new Date(now); date.setDate(date.getDate() + days); date.setHours(hour, minute, 0, 0); return date; };
  const inMinutes = (minutes: number) => { const date = new Date(now.getTime() + minutes * 60_000); date.setSeconds(0, 0); return date; };
  const tonight = at(0, 20);
  return [
    { label: bi('30 分钟后', 'In 30m'), value: toLocalInput(inMinutes(30)) },
    { label: bi('1 小时后', 'In 1h'), value: toLocalInput(inMinutes(60)) },
    ...(tonight.getTime() > now.getTime() + 10 * 60_000 ? [{ label: bi('今晚 20:00', 'Tonight 20:00'), value: toLocalInput(tonight) }] : []),
    { label: bi('明早 09:00', 'Tomorrow 09:00'), value: toLocalInput(at(1, 9)) }
  ];
}
