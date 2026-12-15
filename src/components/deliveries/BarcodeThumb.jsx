import React, { useEffect, useRef } from 'react';
import JsBarcode from 'jsbarcode';

export default function BarcodeThumb({ value, height = 40, className = "w-full h-10", isRx = false, barWidth = 1.5, fit = false }) {
  const svgRef = useRef(null);

  useEffect(() => {
    if (!svgRef.current || !value) return;
    try {
      const barcodeValue = isRx ? String(value).slice(0, 8) : String(value);
      JsBarcode(svgRef.current, barcodeValue, {
        format: 'CODE128',
        lineColor: '#111827',
        width: barWidth,
        height: height,
        displayValue: false,
        margin: 0,
      });
      // OWNER REQUEST (Dec 14 2026): a barcode has to be tappable to enlarge
      // big enough for a scanner. An SVG without a viewBox keeps its pixel
      // width and clips instead of scaling, so `fit` copies the natural size
      // into a viewBox and drops the width/height attributes — the caller's
      // className then scales the whole barcode without losing any bars.
      if (fit) {
        const svg = svgRef.current;
        const w = parseFloat(svg.getAttribute('width')) || 0;
        const h = parseFloat(svg.getAttribute('height')) || 0;
        if (w > 0 && h > 0) {
          svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
          svg.removeAttribute('width');
          svg.removeAttribute('height');
          svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
        }
      }
    } catch {}
  }, [value, height, isRx, barWidth, fit]);

  return <svg ref={svgRef} className={className} aria-hidden="true" />;
}