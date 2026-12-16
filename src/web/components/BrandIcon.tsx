import { useId } from "react";

export function BrandIcon({ className = "h-9 w-9" }: { className?: string }) {
  const uid = useId().replace(/:/g, "");
  const id = (name: string) => `cs-${name}-${uid}`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 512 512"
      fill="none"
      aria-label="CyberStar"
      className={className}
    >
      <defs>
        <radialGradient id={id("bg")} cx="46%" cy="42%" r="70%">
          <stop offset="0%" stopColor="#13224D" />
          <stop offset="48%" stopColor="#0A1128" />
          <stop offset="100%" stopColor="#050815" />
        </radialGradient>
        <linearGradient id={id("rim")} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#67E8F9" stopOpacity="0.38" />
          <stop offset="52%" stopColor="#3B82F6" stopOpacity="0.14" />
          <stop offset="100%" stopColor="#818CF8" stopOpacity="0.34" />
        </linearGradient>
        <radialGradient id={id("aura")} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#38BDF8" stopOpacity="0.32" />
          <stop offset="52%" stopColor="#6366F1" stopOpacity="0.14" />
          <stop offset="100%" stopColor="#050815" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={id("c")} x1="16%" y1="12%" x2="84%" y2="88%">
          <stop offset="0%" stopColor="#67E8F9" />
          <stop offset="34%" stopColor="#38BDF8" />
          <stop offset="68%" stopColor="#4F7DFF" />
          <stop offset="100%" stopColor="#8B7CF6" />
        </linearGradient>
        <linearGradient id={id("sheen")} x1="12%" y1="10%" x2="68%" y2="78%">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.78" />
          <stop offset="45%" stopColor="#A5F3FC" stopOpacity="0.32" />
          <stop offset="100%" stopColor="#818CF8" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={id("qtl")} x1="15%" y1="15%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#BAE6FD" />
        </linearGradient>
        <linearGradient id={id("qtr")} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#67E8F9" />
          <stop offset="100%" stopColor="#60A5FA" />
        </linearGradient>
        <linearGradient id={id("qbl")} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#BAE6FD" />
          <stop offset="100%" stopColor="#60A5FA" />
        </linearGradient>
        <linearGradient id={id("qbr")} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#818CF8" />
          <stop offset="100%" stopColor="#6366F1" />
        </linearGradient>
        <radialGradient id={id("core")} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.92" />
          <stop offset="50%" stopColor="#E0F7FF" stopOpacity="0.35" />
          <stop offset="100%" stopColor="#67E8F9" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={id("node")} cx="32%" cy="28%" r="72%">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="35%" stopColor="#67E8F9" />
          <stop offset="75%" stopColor="#60A5FA" />
          <stop offset="100%" stopColor="#8B5CF6" />
        </radialGradient>
      </defs>

      <rect x="0" y="0" width="512" height="512" rx="116" fill={`url(#${id("bg")})`} />
      <rect
        x="2"
        y="2"
        width="508"
        height="508"
        rx="114"
        stroke={`url(#${id("rim")})`}
        strokeWidth="3"
      />
      <circle cx="256" cy="256" r="176" fill={`url(#${id("aura")})`} />

      {/* C-shaped orbital shield ring */}
      <path
        d="M 334.8 147.6 A 134 134 0 1 0 374.3 318.9"
        stroke={`url(#${id("c")})`}
        strokeWidth="30"
        strokeLinecap="round"
      />
      <path
        d="M 326 136 A 144 144 0 0 0 120 304"
        stroke={`url(#${id("sheen")})`}
        strokeWidth="3.5"
        strokeLinecap="round"
      />

      {/* Concave 4-point polar star */}
      <path d="M 256 156 C 246 220 220 246 156 256 L 256 256 Z" fill={`url(#${id("qtl")})`} />
      <path d="M 256 156 C 266 220 292 246 356 256 L 256 256 Z" fill={`url(#${id("qtr")})`} />
      <path d="M 156 256 C 220 266 246 292 256 356 L 256 256 Z" fill={`url(#${id("qbl")})`} />
      <path d="M 356 256 C 292 266 266 292 256 356 L 256 256 Z" fill={`url(#${id("qbr")})`} />
      <circle cx="256" cy="256" r="30" fill={`url(#${id("core")})`} />

      {/* Converging signal orb */}
      <circle cx="388" cy="196" r="19" fill={`url(#${id("node")})`} />
      <circle cx="382.5" cy="190.5" r="5" fill="#FFFFFF" opacity="0.88" />
    </svg>
  );
}
