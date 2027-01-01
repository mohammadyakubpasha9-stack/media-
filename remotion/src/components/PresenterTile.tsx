import { Img, staticFile, useCurrentFrame } from "remotion";
import type { BrandConfig } from "../../../pipeline/src/config";

// Presenter tile: renders the brand avatar image when `brand.avatarImage` is set (bundled under remotion/public/),
// otherwise the animated brand host mark (no human-like face, no third-party likeness).
// Loop bookends pass frameOverride={0} so the opening and closing frames render identically.
export const PresenterTile: React.FC<{ brand: BrandConfig; size?: number; frameOverride?: number }> = ({ brand, size = 320, frameOverride }) => {
  const liveFrame = useCurrentFrame();
  const frame = frameOverride ?? liveFrame;
  const pulse = 1 + Math.sin(frame * 0.08) * 0.02;
  const bars = Array.from({ length: 7 }, (_, i) => 0.35 + 0.65 * Math.abs(Math.sin(frame * 0.12 + i * 0.7)));
  return (
    <div style={{ width: size, height: size, borderRadius: size / 2, transform: `scale(${pulse})`, border: `6px solid ${brand.colors.primary}`, boxShadow: `0 0 60px ${brand.colors.primary}66, inset 0 0 40px ${brand.colors.primary}33`, background: `radial-gradient(circle at 50% 35%, ${brand.colors.primary}44, ${brand.colors.background} 70%)`, display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
      {brand.avatarImage ? (
        <Img src={staticFile(brand.avatarImage)} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
      ) : (
        <div style={{ display: "flex", alignItems: "flex-end", gap: 10, height: size * 0.36 }}>
          {bars.map((b, i) => <div key={i} style={{ width: size * 0.055, height: `${Math.round(b * 100)}%`, borderRadius: 8, background: i % 2 === 0 ? brand.colors.primary : brand.colors.accent }} />)}
        </div>
      )}
    </div>
  );
};
