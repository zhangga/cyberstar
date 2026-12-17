import { useEffect, useRef, useState } from "react";
import { ChartNoAxesCombined, ChevronLeft, ChevronRight, ChevronUp } from "lucide-react";
import type { ValueDay, ValueMetrics, ValueReport } from "../../shared/valueReport.js";
import "./ValuePanel.css";

type Metric = {
  key: keyof ValueMetrics;
  name: string;
  unit: string;
  ratio?: (m: ValueMetrics) => [number, number];
};
type Category = Metric & {
  key: "saved" | "avoided" | "afterReminder";
  short: string;
  rows: Metric[];
  explain: string[];
};

const categories: Category[] = [
  {
    key: "saved", name: "估算省下操作", short: "估算省下", unit: "次",
    rows: [
      { key: "adoptionRate", name: "草稿采纳率", unit: "%", ratio: m => [m.adopted + m.edited, m.handled] },
      { key: "adopted", name: "原样采纳", unit: "条" },
      { key: "edited", name: "修改后发送", unit: "条" },
      { key: "reactions", name: "表情回应", unit: "次" },
      { key: "ai", name: "AI 任务送达", unit: "次" },
    ],
    explain: [
      "原样采纳或 AI 任务送达，每条估算省下 1 次操作。修改后发送按 0.5 次、表情回应按 0.3 次折算。同一条消息只计一次。",
      "草稿采纳率 =（原样采纳 + 修改后发送）÷ 已处理的有效草稿数。主动忽略的草稿也算已处理。",
    ],
  },
  {
    key: "avoided", name: "减少即时打扰", short: "少打扰", unit: "次",
    rows: [
      { key: "compressionRate", name: "提醒压缩率", unit: "%", ratio: m => [m.avoided, m.eligible] },
      { key: "recoveryRate", name: "过滤后捞回率", unit: "%", ratio: m => [m.recovered, m.filtered] },
      { key: "immediate", name: "即时单推", unit: "次" },
      { key: "deferred", name: "延后提醒", unit: "条" },
      { key: "digestCards", name: "汇总卡", unit: "张" },
    ],
    explain: [
      "减少的即时打扰 = 应提醒条数 − 成功单推次数 − 汇总卡张数。只计已送达或汇总前已处理的消息，按结算日统计。提醒压缩率以应提醒条数为分母。",
      "过滤后捞回率 = 通过表情主动捞回的条数 ÷ AI 静默过滤的条数。按过滤日统计，仅供判断过滤效果，不能代表误判率。",
    ],
  },
  {
    key: "afterReminder", name: "提醒后完成", short: "提醒后完成", unit: "项",
    rows: [
      { key: "onTimeRate", name: "承诺按时完成率", unit: "%", ratio: m => [m.onTime, m.due] },
      { key: "captured", name: "自动捕获承诺", unit: "项" },
      { key: "rescued", name: "逾期补救", unit: "项" },
      { key: "helped", name: "反馈「差点忘了」", unit: "项" },
    ],
    explain: [
      "统计最近一次飞书晨报或复盘提醒送达后 24 小时内完成的承诺。其中，超过截止日才完成的记为逾期补救。",
      "承诺按时完成率 = 在截止日结束前完成的承诺数 ÷ 期间应到期的承诺数。按最新截止日统计，包含今天到期的承诺。",
    ],
  },
];

const periods = { 1: "今日", 7: "近 7 天", 30: "近 30 天" };
type Period = keyof typeof periods;
function currentPeriod(): Period | null {
  return location.hash === "#value-30" ? 30 : location.hash === "#value-7" ? 7 : location.hash === "#value-1" ? 1 : null;
}
function dateLabel(date: string) {
  return date.slice(5).replace("-", "/");
}
function round(value: number) {
  return Number(value.toFixed(1));
}
function format(metric: Metric, value: number | null) {
  return value == null ? "—" : round(value) + (metric.ratio ? "%" : " " + metric.unit);
}
function hasActivity(data: ValueMetrics) {
  return Object.values(data).some(v => typeof v === "number" && v !== 0);
}

export function ValuePanel({ report, onNavigate }: { report: ValueReport; onNavigate: (target: string) => void }) {
  const [period, setPeriod] = useState(currentPeriod);
  const [category, setCategory] = useState(categories[0]);
  const [metric, setMetric] = useState<Metric>(categories[0]);
  const [selected, setSelected] = useState("");
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    let frame = 0;
    const sync = () => {
      const next = currentPeriod();
      setPeriod(next);
      setSelected("");
      cancelAnimationFrame(frame);
      if (next) frame = requestAnimationFrame(() => {
        panel.current?.scrollIntoView({ block: "start" });
        panel.current?.querySelector<HTMLButtonElement>(".value-period [aria-pressed=true]")?.focus({ preventScroll: true });
      });
    };
    sync();
    window.addEventListener("hashchange", sync);
    return () => { cancelAnimationFrame(frame); window.removeEventListener("hashchange", sync); };
  }, []);

  const { today, startedOn } = report;
  if (!period) return (
    <section ref={panel} className="surface value-summary" aria-label="今日价值">
      <div className="value-head">
        <h2><ChartNoAxesCombined />今日价值</h2>
        <button onClick={() => onNavigate("/#value-7")}>近 7 天</button>
        <button onClick={() => onNavigate("/#value-30")}>近 30 天</button>
      </div>
      <button className="value-today" onClick={() => onNavigate("/#value-1")} aria-expanded={false}>
        <span className="sr-only">查看今日价值明细</span>
        {!today.tracked || !hasActivity(today) ? <span className="value-empty">
          {!today.tracked ? "今日尚未采集" : startedOn === today.date ? "统计已开启，等待首次处理" : "今日暂无处理记录"}
        </span> : categories.map(c => <span key={c.key} className="value-number">
          {c.short}<span><strong>{round(today[c.key])}</strong>{c.unit}</span>
        </span>)}
        <ChevronRight />
      </button>
    </section>
  );

  const range = period === 1 ? null : period === 7 ? report.week : report.month;
  const total = range?.total ?? today;
  const days = range?.days ?? [today];
  const recorded = days.filter(d => d.tracked).length;
  const day = days.find(d => d.date === selected) ?? days[days.length - 1];
  return (
    <section className="surface value-detail" ref={panel} id={"value-" + period} aria-label="价值统计">
      <div className="value-head">
        <h2><ChartNoAxesCombined />价值统计</h2>
        <div className="value-period" role="group" aria-label="统计周期">
          {([1, 7, 30] as const).map(p => <button key={p} aria-pressed={period === p}
            onClick={() => { if (period !== p) onNavigate("/#value-" + p); }}>{periods[p]}</button>)}
        </div>
        <button className="icon-button" title="收起价值统计" aria-label="收起价值统计" aria-expanded
          onClick={() => {
            onNavigate("/");
            requestAnimationFrame(() => panel.current?.querySelector<HTMLButtonElement>(".value-today")?.focus({ preventScroll: true }));
          }}><ChevronUp /></button>
      </div>
      <p className="value-coverage">
        {range ? dateLabel(days[0].date) + " – " + dateLabel(today.date) + " · 已记录 " + recorded + " 天" : today.date}
        {recorded > 0 && startedOn >= days[0].date && <> · {dateLabel(startedOn)} 开始记录，首日数据可能不完整</>}
        {recorded > 0 && !hasActivity(total) && <> · 这段时间暂无处理记录</>}
      </p>
      {!recorded ? <p className="value-empty">此期间尚未采集数据。</p> : <>
        <div className="value-keys" role="group" aria-label="查看价值明细">
          {categories.map(c => <button key={c.key} aria-pressed={category === c}
            onClick={() => { setCategory(c); setMetric(c); }}>
            <span>{c.name}</span><strong>{round(total[c.key])}</strong>{c.unit}
          </button>)}
        </div>
        <div className="value-insights">
          <div>
            {range && <Trend days={days} day={day} metric={metric} onSelect={setSelected} />}
            <div className="value-explain">
              {category.explain.map(line => <p key={line}>{line}</p>)}
            </div>
          </div>
          <div className="value-stats" role="group" aria-label={category.name + "明细"}>
            <div className="value-row value-columns">
              <span>{range ? "选指标看趋势" : "指标"}</span>
              <span>{periods[period]}</span>
              {range && <span>{dateLabel(day.date)}</span>}
            </div>
            {[category, ...category.rows].map(row => {
              const cells = <>
                <span>{row.name}</span>
                <Reading metric={row} data={total} />
                {range && (day.tracked ? <Reading metric={row} data={day} /> : <span>未采集</span>)}
              </>;
              return range ? <button className="value-row" key={row.key} aria-pressed={row === metric}
                onClick={() => {
                  setMetric(row);
                  panel.current?.querySelector(".value-trend")?.scrollIntoView({ block: "nearest" });
                }}>{cells}</button> : <div className="value-row" key={row.key}>{cells}</div>;
            })}
            {category.key === "avoided" && <p>延后原因 · 低优汇总 {total.low}，专注或免打扰 {total.focus}，个人习惯 {total.habit}，提醒范围 {total.policy}。</p>}
            <p>比例下方为实际计数。没有样本时显示「—」。</p>
          </div>
        </div>
      </>}
    </section>
  );
}

function Reading({ metric, data }: { metric: Metric; data: ValueMetrics }) {
  const ratio = metric.ratio?.(data);
  return <span>{format(metric, data[metric.key])}
    {ratio && ratio[1] > 0 && <small>{ratio.join(" / ")}</small>}
  </span>;
}

function Trend({ days, day, metric, onSelect }: {
  days: ValueDay[]; day: ValueDay; metric: Metric; onSelect: (date: string) => void;
}) {
  const index = days.indexOf(day);
  const peak = metric.ratio ? 100 : Math.max(1, ...days.map(d => d.tracked ? d[metric.key] ?? 0 : 0));
  const reading = (d: ValueDay) => !d.tracked ? "未采集" : d[metric.key] == null ? "暂无样本" : format(metric, d[metric.key]);
  const bars = useRef<HTMLDivElement>(null);
  return (
    <div className="value-trend">
      <div className="value-readout">
        <h3>{metric.name}</h3>
        <button className="icon-button" aria-label="前一天" disabled={index === 0}
          onClick={() => onSelect(days[index - 1].date)}><ChevronLeft /></button>
        <span role="status">{dateLabel(day.date)} <strong>{reading(day)}</strong></span>
        <button className="icon-button" aria-label="后一天" disabled={index === days.length - 1}
          onClick={() => onSelect(days[index + 1].date)}><ChevronRight /></button>
      </div>
      <div className="value-chart">
        <div className="value-scale" aria-hidden>{format(metric, peak)}<span>0</span></div>
        <div className="value-bars" ref={bars} role="group" aria-label={metric.name + "每日趋势，使用左右方向键切换日期"}>
          {days.map((d, i) => {
            const value = d[metric.key];
            const label = d.date + " " + metric.name + " " + reading(d);
            return <button key={d.date} aria-pressed={day === d} title={label} aria-label={label}
              tabIndex={i === index ? 0 : -1} onClick={() => onSelect(d.date)}
              onKeyDown={event => {
                const target = event.key === "ArrowRight" ? i + 1 : event.key === "ArrowLeft" ? i - 1
                  : event.key === "Home" ? 0 : event.key === "End" ? days.length - 1 : null;
                if (target == null || !days[target]) return;
                event.preventDefault();
                onSelect(days[target].date);
                bars.current?.querySelectorAll("button")[target]?.focus({ preventScroll: true });
              }}>
              <i data-state={!d.tracked ? "missing" : value == null ? "empty" : value === 0 ? "zero" : "value"}
                style={{ height: (d.tracked ? (value ?? 0) * 100 / peak : 100) + "%" }} />
            </button>;
          })}
        </div>
        <div className="value-dates" aria-hidden>
          {[0, Math.floor((days.length - 1) / 2), days.length - 1].map(i => <span key={i}>{dateLabel(days[i].date)}</span>)}
        </div>
      </div>
      {days.some(d => !d.tracked) && <p className="value-key">斜线表示未采集，不计入统计。</p>}
    </div>
  );
}
