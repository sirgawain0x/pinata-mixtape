import { keccak256, toBytes } from "viem";

const palettes = [
  ["#162843", "#62fbc1", "#ab9cff"],
  ["#30204b", "#ffb777", "#ff76ac"],
  ["#102b38", "#71dfff", "#e2ff73"],
  ["#301f39", "#ff82af", "#8cf7db"],
  ["#192344", "#aaa1ff", "#ffdb80"],
  ["#183731", "#beff83", "#4adfce"],
];

export default function WalletAvatar({ address }: { address: string }) {
  // Normalize checksum casing so the same wallet always gets the same pattern.
  const seed = toBytes(keccak256(toBytes(address.toLowerCase())));
  const colors = palettes[seed[31] % palettes.length];

  return (
    <svg aria-hidden="true" viewBox="0 0 10 10" shapeRendering="crispEdges">
      <rect width="10" height="10" fill={colors[0]} />
      {Array.from({ length: 64 }, (_, i) => {
        const x = i % 8;
        const y = Math.floor(i / 8);
        const value = seed[y * 4 + Math.min(x, 7 - x)] % 5;
        if (value < 2) return null;
        return <rect key={i} x={x + 1} y={y + 1} width="1" height="1" fill={colors[value === 4 ? 2 : 1]} />;
      })}
    </svg>
  );
}
