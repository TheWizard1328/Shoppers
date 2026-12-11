import React from 'react';

/**
 * Weekend and stat-holiday shading for the day charts (owner requests Dec 9 2026).
 * Recharts renders <Customized> inside the chart with the axis maps, so the bands
 * are placed on the real band scale instead of guessed pixel offsets, and drawn
 * before the grid so the grid lines stay on top. Works for one row per day (Driver
 * Daily Breakdown) and for a grouped axis where several rows share a day (Store
 * Breakdown by Day).
 */
export const isWeekendDay = (year, month, day) => {
  const dayNumber = Number(day);
  if (!dayNumber || !month) return false;
  const weekday = new Date(Number(year), Number(month) - 1, dayNumber).getDay();
  return weekday === 0 || weekday === 6;
};

// Consecutive matching rows merge into one band, so Saturday and Sunday read as a
// single block instead of two touching rectangles.
const bandsFor = (scale, bandWidth, rows, xValue, match) => {
  const bands = [];
  let start = null;
  let end = null;
  rows.forEach((row) => {
    const x = scale(xValue(row));
    if (x == null || Number.isNaN(x)) return;
    if (match(row)) {
      if (start == null) start = x;
      end = x + bandWidth;
    } else if (start != null) {
      bands.push([start, end]);
      start = null;
      end = null;
    }
  });
  if (start != null) bands.push([start, end]);
  return bands;
};

const WeekendBands = ({
  xAxisMap, yAxisMap, rows, xValue, isWeekend, isHoliday,
  fill = 'rgba(100,116,139,0.16)', holidayFill = 'rgba(37,99,235,0.20)',
}) => {
  if (!rows || !rows.length || !xAxisMap || !yAxisMap) return null;
  const xAxis = Object.values(xAxisMap)[0];
  const yAxis = Object.values(yAxisMap)[0];
  const scale = xAxis && xAxis.scale;
  if (!scale) return null;
  const bandWidth = typeof scale.bandwidth === 'function' ? scale.bandwidth() : 0;
  if (!bandWidth) return null;

  const top = typeof yAxis.y === 'number' ? yAxis.y : 0;
  const height = typeof yAxis.height === 'number' ? yAxis.height : 0;

  // Holidays are drawn last so a holiday that lands on a weekend still reads blue.
  const weekendBands = isWeekend ? bandsFor(scale, bandWidth, rows, xValue, isWeekend) : [];
  const holidayBands = isHoliday ? bandsFor(scale, bandWidth, rows, xValue, isHoliday) : [];

  return (
    <g pointerEvents="none">
      {weekendBands.map(([x1, x2]) => (
        <rect key={`w${x1}-${x2}`} x={x1} y={top} width={Math.max(0, x2 - x1)} height={height} fill={fill} />
      ))}
      {holidayBands.map(([x1, x2]) => (
        <rect key={`h${x1}-${x2}`} x={x1} y={top} width={Math.max(0, x2 - x1)} height={height} fill={holidayFill} />
      ))}
    </g>
  );
};

/**
 * GROUP-CENTRED AXIS LABELS (owner request Dec 11 2026): "the Date values to be
 * centered under the column sets and not the first bar of each day set." On the
 * grouped axis several rows share one day, so a per-category tick can only ever
 * sit under the first bar. This overlay walks the same band scale the bars use,
 * collects each group's first and last band, and draws one label at the middle of
 * the whole set.
 */
export const GroupCenteredLabels = ({
  xAxisMap, yAxisMap, rows, xValue, groupValue, labelValue,
  // Recharts hands <Customized> its own `offset` object, so a prop called offset
  // here is silently replaced and the label's y becomes "296[object Object]",
  // which the browser drops and the day numbers vanish (owner report Dec 11
  // 2026). Every custom prop is namespaced away from Recharts' own keys.
  labelFontSize = 11, labelColor = 'var(--text-slate-600)', labelOffset = 14,
}) => {
  if (!rows || !rows.length || !xAxisMap || !yAxisMap) return null;
  const xAxis = Object.values(xAxisMap)[0];
  const yAxis = Object.values(yAxisMap)[0];
  const scale = xAxis && xAxis.scale;
  if (!scale) return null;
  const bandWidth = typeof scale.bandwidth === 'function' ? scale.bandwidth() : 0;
  if (!bandWidth) return null;
  const top = typeof yAxis.y === 'number' ? yAxis.y : 0;
  const height = typeof yAxis.height === 'number' ? yAxis.height : 0;
  const offsetPx = Number.isFinite(Number(labelOffset)) ? Number(labelOffset) : 14;

  const groups = [];
  let current = null;
  rows.forEach((row) => {
    const key = groupValue(row);
    const x = scale(xValue(row));
    if (x == null || Number.isNaN(x)) return;
    if (!current || current.key !== key) {
      current = { key, start: x, end: x + bandWidth, label: labelValue(row) };
      groups.push(current);
    } else {
      current.end = x + bandWidth;
    }
  });

  return (
    <g pointerEvents="none">
      {groups.map((group) => (
        <text
          key={`group-${group.key}`}
          x={(group.start + group.end) / 2}
          y={top + height + offsetPx}
          textAnchor="middle"
          fill={labelColor}
          fontSize={labelFontSize}
          fontWeight={600}
        >
          {group.label}
        </text>
      ))}
    </g>
  );
};

export default WeekendBands;
