import qrcode from 'qrcode-generator';
import { useMemo } from 'react';

/** Renders a QR code as SVG rects (no innerHTML). */
export function Qr({ text, size = 200 }: { text: string; size?: number }) {
  const cells = useMemo(() => {
    const q = qrcode(0, 'M');
    q.addData(text);
    q.make();
    const n = q.getModuleCount();
    const out: Array<[number, number]> = [];
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) out.push([c, r]);
    return { n, out };
  }, [text]);
  const pad = 4;
  const dim = cells.n + pad * 2;
  return (
    <svg className="ib-qr" width={size} height={size} viewBox={`0 0 ${dim} ${dim}`} role="img" aria-label="Authenticator QR code" shapeRendering="crispEdges">
      <rect width={dim} height={dim} fill="#fff" />
      {cells.out.map(([x, y]) => <rect key={`${x}-${y}`} x={x + pad} y={y + pad} width={1} height={1} fill="#000" />)}
    </svg>
  );
}
