"use client";

import { useMemo } from "react";
import { encode } from "uqr";

type QrCodeSvgProps = {
  value: string;
  label: string;
  className?: string;
};

export default function QrCodeSvg({ value, label, className }: QrCodeSvgProps) {
  const { size, path } = useMemo(() => {
    if (!value) return { size: 1, path: "" };
    const result = encode(value, { ecc: "M", border: 2 });
    const modules = result.data;
    const count = modules.length;
    const parts: string[] = [];
    for (let y = 0; y < count; y++) {
      const row = modules[y];
      if (!row) continue;
      for (let x = 0; x < count; x++) {
        if (row[x]) {
          parts.push(`M${x},${y}h1v1h-1z`);
        }
      }
    }
    return { size: count, path: parts.join("") };
  }, [value]);

  if (!value || !path) return null;

  return (
    <svg
      aria-label={label}
      className={className}
      role="img"
      shapeRendering="crispEdges"
      viewBox={`0 0 ${size} ${size}`}
    >
      <rect fill="#ffffff" height={size} width={size} x={0} y={0} />
      <path d={path} fill="#0a0a0a" />
    </svg>
  );
}
